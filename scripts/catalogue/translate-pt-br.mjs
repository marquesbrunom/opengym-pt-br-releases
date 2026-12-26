#!/usr/bin/env node
// Batch translator for catalogue/i18n/pt-BR.json (instructions & descriptions).
//
// Features:
//   - Zero external dependencies (uses Node 22 built-in fetch + fs)
//   - Deduplicates identical instruction steps & descriptions before sending to the API
//     (saves ~30% of instruction tokens across the v1.4 catalogue)
//   - Persistent cache saved after every batch (fully resumable after Ctrl+C or rate limits)
//   - Supports Gemini API (GEMINI_API_KEY) and any OpenAI-compatible endpoint
//     (OPENAI_API_KEY + optional OPENAI_BASE_URL for OpenRouter, Groq, Ollama, LM Studio, vLLM...)
//   - Built-in validator mirroring frontend/src/lib/pt-br-instructions.test.js
//   - Never overwrites existing translations in catalogue/i18n/pt-BR.json
//
// Examples:
//   node scripts/catalogue/translate-pt-br.mjs --status
//   node scripts/catalogue/translate-pt-br.mjs --dry-run --limit 20
//   GEMINI_API_KEY=... node scripts/catalogue/translate-pt-br.mjs --field instr --limit 50 --build
//   GEMINI_API_KEY=... node scripts/catalogue/translate-pt-br.mjs --field all --batch-size 40 --build
//   OPENAI_API_KEY=... OPENAI_BASE_URL=http://localhost:11434/v1 node scripts/catalogue/translate-pt-br.mjs --model qwen2.5:14b --field desc

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const DEFAULT_EXERCISES_DIR = path.join(ROOT, 'catalogue/exercises')
const DEFAULT_OUT = path.join(ROOT, 'catalogue/i18n/pt-BR.json')
const DEFAULT_CACHE = path.join(ROOT, 'catalogue/i18n/.pt-br-translation-cache.json')

const SYSTEM_PROMPT = `Você é um tradutor especialista em musculação e condicionamento físico para português do Brasil (pt-BR).
Traduza cada frase do inglês para português do Brasil natural, claro e direto, como se fala em academias no Brasil.

REGRAS OBRIGATÓRIAS:
1. Use EXCLUSIVAMENTE português do Brasil (pt-BR). NUNCA use português de Portugal (pt-PT).
   - Use "academia" (NUNCA "ginásio").
   - Use "quadril" (NUNCA "anca").
   - Use "abdômen" (NUNCA "abdómen").
   - Use "panturrilha(s)" (NUNCA "gémeos").
   - Use "chão" ou "solo" (NUNCA "piso").
   - Use "escápula(s)" (NUNCA "omoplata").
   - Use "halter(es)" (NUNCA "peso de mão").
   - Use "barra fixa" (NUNCA "barra de elevações").
   - Use "pegada pronada" (NUNCA "pegada por cima").
   - Use "pegada supinada" (NUNCA "pegada invertida" ou "pegada inversa").
   - Use "faixa elástica" ou "elástico" (NUNCA "banda").
   - Use "bola de pilates" ou "bola de estabilidade" (NUNCA "bola suíça").
   - Use "core" apenas se não houver alternativa — prefira "abdômen", "tronco" ou "região central do corpo".
   - Evite "flexionar a barra / o halter / os pesos / a mão"; use "dobrar os cotovelos", "fazer a rosca", etc.
   - Use "tela" (NUNCA "ecrã"), "você" (NUNCA "tu"), "salvar", "configurações".
2. Quando o original mencionar "kettlebell", mantenha a palavra "kettlebell" (NUNCA troque por "halter").
3. Não deixe nenhuma palavra solta em inglês que deveria ser traduzida (the, your, with, from, toward, repeat, desired, starting, slowly, hold, while, then, back, straight, ground, feet, hands, body, legs, arms, knees, shoulders).
4. Para exercícios de rosca de punho invertida (reverse wrist curl), descreva extensão dos punhos ("estenda lentamente os punhos").
5. Mantenha a mesma quantidade de itens, na mesma ordem exata, sem omitir nem juntar frases.
6. Retorne APENAS um array JSON válido de strings traduzidas, sem markdown, sem comentários e sem texto extra.`

// Exact regexes mirroring frontend/src/lib/pt-br-instructions.test.js
const EN_LEAK_RE = /(?:^|[^\p{L}])(?:the|your|with|from|towards?|repeat|desired|starting|slowly|hold|while|then|back|straight|ground|feet|hands|body|legs|arms|knees|shoulders)(?=$|[^\p{L}])/iu
const PT_PT_RE = /(?:^|[^\p{L}])(?:ginásio|anca|abdómen|gémeos|ecrã|core|banda|piso|omoplata|peso de mão|barra de elevações|pegada por cima|pegada invertida|pegada inversa|bola suíça)(?=$|[^\p{L}])/iu
const FLEXION_RE = /flexion\p{L}*\s+(?:a\s+|o\s+|os\s+|um\s+|uma\s+)?(?:barra|pesos?|halter(?:es)?|mão)(?=$|[^\p{L}])/iu

function parseArgs(argv) {
  const args = {
    status: false,
    dryRun: false,
    strict: false,
    build: false,
    field: 'all', // 'instr' | 'desc' | 'all'
    batchSize: 40,
    limit: 0,
    ids: null,
    concurrency: 1,
    delayMs: 300,
    provider: '',
    model: '',
    out: DEFAULT_OUT,
    cache: DEFAULT_CACHE,
    exercisesDir: DEFAULT_EXERCISES_DIR,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--status') args.status = true
    else if (a === '--dry-run') args.dryRun = true
    else if (a === '--strict') args.strict = true
    else if (a === '--build') args.build = true
    else if (a === '--field') args.field = argv[++i]
    else if (a === '--batch-size') args.batchSize = Number(argv[++i])
    else if (a === '--limit') args.limit = Number(argv[++i])
    else if (a === '--ids') args.ids = new Set(argv[++i].split(',').map(s => s.trim()).filter(Boolean))
    else if (a === '--concurrency') args.concurrency = Math.max(1, Number(argv[++i]))
    else if (a === '--delay-ms') args.delayMs = Math.max(0, Number(argv[++i]))
    else if (a === '--provider') args.provider = argv[++i]
    else if (a === '--model') args.model = argv[++i]
    else if (a === '--out') args.out = path.resolve(argv[++i])
    else if (a === '--cache') args.cache = path.resolve(argv[++i])
    else if (a === '--help' || a === '-h') {
      console.log(`Uso: node scripts/catalogue/translate-pt-br.mjs [opções]

Opções:
  --status            Mostra o progresso atual sem chamar API
  --dry-run           Simula os lotes e contagem de strings únicas sem chamar API
  --field <tipo>      instr | desc | all (padrão: all)
  --batch-size <N>    Strings únicas por requisição (padrão: 40)
  --limit <N>         Processa no máximo N exercícios
  --ids <id1,id2>     Traduz apenas os IDs informados
  --concurrency <N>   Requisições em paralelo (padrão: 1)
  --delay-ms <N>      Pausa em ms entre lotes por worker (padrão: 300)
  --provider <nome>   gemini | openai (auto-detectado por env var)
  --model <nome>      Sobrescreve o modelo padrão
  --strict            Não salva no JSON strings que falharem na validação pt-BR
  --build             Executa scripts/catalogue/build.mjs ao finalizar
  --out <arquivo>     Caminho de saída (padrão: catalogue/i18n/pt-BR.json)
  --cache <arquivo>   Caminho do cache (padrão: catalogue/i18n/.pt-br-translation-cache.json)
`)
      process.exit(0)
    } else {
      throw new Error(`Argumento desconhecido: ${a}`)
    }
  }
  if (!['instr', 'desc', 'all'].includes(args.field)) {
    throw new Error(`--field inválido: ${args.field} (use instr, desc ou all)`)
  }
  if (!Number.isFinite(args.batchSize) || args.batchSize < 1) {
    throw new Error(`--batch-size inválido: ${args.batchSize}`)
  }
  return args
}

function loadExercises(dir) {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  const list = []
  for (const f of files) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    if (data.variantOf) continue
    list.push(data)
  }
  return list
}

function loadJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function saveJson(file, data) {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

function validatePair(source, translated) {
  const issues = []
  if (typeof translated !== 'string' || !translated.trim()) {
    issues.push('vazio')
    return issues
  }
  if (translated.trim() === source.trim()) {
    issues.push('igual ao original em inglês')
  }
  if (EN_LEAK_RE.test(translated)) {
    issues.push(`possível vazamento EN (${translated.match(EN_LEAK_RE)?.[0]?.trim()})`)
  }
  if (PT_PT_RE.test(translated)) {
    issues.push(`termo pt-PT (${translated.match(PT_PT_RE)?.[0]?.trim()})`)
  }
  if (FLEXION_RE.test(translated)) {
    issues.push('uso de "flexionar" objeto')
  }
  if (/kettlebells?/iu.test(source) && !/kettlebells?/iu.test(translated)) {
    issues.push('perdeu "kettlebell"')
  }
  return issues
}

function resolveProvider(args) {
  let provider = args.provider
  if (!provider) {
    if (process.env.GEMINI_API_KEY) provider = 'gemini'
    else if (process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL) provider = 'openai'
  }
  if (!provider) {
    throw new Error('Defina GEMINI_API_KEY ou OPENAI_API_KEY (ou OPENAI_BASE_URL) antes de executar.')
  }
  const model = args.model || (provider === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o-mini')
  return { provider, model }
}

function extractJsonArray(rawText) {
  const text = String(rawText || '').trim()
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : text
  const parsed = JSON.parse(candidate)
  if (Array.isArray(parsed)) return parsed
  if (parsed && Array.isArray(parsed.translations)) return parsed.translations
  throw new Error('Resposta JSON não é um array de strings')
}

async function callGemini(strings, model) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) throw new Error('GEMINI_API_KEY ausente')
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{
        role: 'user',
        parts: [{
          text: `Traduza exatamente estes ${strings.length} itens do inglês para português do Brasil (pt-BR). Retorne um array JSON com exatamente ${strings.length} strings na mesma ordem:\n${JSON.stringify(strings)}`
        }]
      }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'ARRAY',
          items: { type: 'STRING' }
        }
      }
    })
  })
  if (!res.ok) {
    const body = await res.text()
    const err = new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 300)}`)
    err.status = res.status
    throw err
  }
  const json = await res.json()
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text
  return extractJsonArray(text)
}

async function callOpenAI(strings, model) {
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const apiKey = process.env.OPENAI_API_KEY || ''
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: `Traduza exatamente estes ${strings.length} itens do inglês para português do Brasil (pt-BR). Retorne APENAS um array JSON com exatamente ${strings.length} strings na mesma ordem:\n${JSON.stringify(strings)}`
        }
      ]
    })
  })
  if (!res.ok) {
    const body = await res.text()
    const err = new Error(`OpenAI-compat HTTP ${res.status}: ${body.slice(0, 300)}`)
    err.status = res.status
    throw err
  }
  const json = await res.json()
  const text = json?.choices?.[0]?.message?.content
  return extractJsonArray(text)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function translateBatchWithRetry(strings, provider, model, maxRetries = 5) {
  let attempt = 0
  while (true) {
    attempt++
    try {
      const out = provider === 'gemini'
        ? await callGemini(strings, model)
        : await callOpenAI(strings, model)
      if (out.length !== strings.length) {
        throw new Error(`Tamanho divergente: esperado ${strings.length}, recebido ${out.length}`)
      }
      return out.map(s => String(s ?? '').trim())
    } catch (err) {
      const retryable = !err.status || err.status === 429 || err.status >= 500
      if (!retryable || attempt >= maxRetries) throw err
      const wait = Math.min(30000, 1500 * Math.pow(2, attempt - 1))
      console.warn(`  [retry ${attempt}/${maxRetries}] ${err.message} — aguardando ${Math.round(wait / 1000)}s...`)
      await sleep(wait)
    }
  }
}

function collectPending(exercises, cat, args) {
  const wantInstr = args.field === 'instr' || args.field === 'all'
  const wantDesc = args.field === 'desc' || args.field === 'all'
  const targetExercises = []
  const uniqueStrings = new Set()

  let totalMissingInstr = 0
  let totalMissingDesc = 0

  for (const ex of exercises) {
    const row = cat[ex.id] || {}
    const needInstr = wantInstr && Array.isArray(ex.instructions) && ex.instructions.length > 0 && (!Array.isArray(row.instructions) || row.instructions.length !== ex.instructions.length)
    const needDesc = wantDesc && typeof ex.description === 'string' && ex.description.trim().length > 0 && !(typeof row.description === 'string' && row.description.trim().length > 0)
    if (needInstr) totalMissingInstr++
    if (needDesc) totalMissingDesc++
    if (args.ids && !args.ids.has(ex.id)) continue
    if (!needInstr && !needDesc) continue
    targetExercises.push({ ex, needInstr, needDesc })
    if (args.limit > 0 && targetExercises.length >= args.limit) break
  }

  for (const item of targetExercises) {
    if (item.needInstr) {
      for (const step of item.ex.instructions) uniqueStrings.add(step)
    }
    if (item.needDesc) {
      uniqueStrings.add(item.ex.description)
    }
  }

  return { targetExercises, uniqueStrings: [...uniqueStrings], totalMissingInstr, totalMissingDesc }
}

function applyCacheToCatalogue(exercises, cat, cache, strict) {
  let updatedInstr = 0
  let updatedDesc = 0
  let flagged = 0
  for (const ex of exercises) {
    const row = cat[ex.id] || (cat[ex.id] = {})
    if (Array.isArray(ex.instructions) && ex.instructions.length > 0 && (!Array.isArray(row.instructions) || row.instructions.length !== ex.instructions.length)) {
      const translatedSteps = ex.instructions.map(step => cache[step])
      if (translatedSteps.every(s => typeof s === 'string' && s.trim())) {
        const bad = ex.instructions.some((step, i) => validatePair(step, translatedSteps[i]).length > 0)
        if (bad) flagged++
        if (!strict || !bad) {
          row.instructions = translatedSteps
          updatedInstr++
        }
      }
    }
    if (typeof ex.description === 'string' && ex.description.trim() && !(typeof row.description === 'string' && row.description.trim())) {
      const translated = cache[ex.description]
      if (typeof translated === 'string' && translated.trim()) {
        const bad = validatePair(ex.description, translated).length > 0
        if (bad) flagged++
        if (!strict || !bad) {
          row.description = translated
          updatedDesc++
        }
      }
    }
  }
  return { updatedInstr, updatedDesc, flagged }
}

function printStatus(exercises, cat, cache) {
  let total = exercises.length
  let names = 0, instr = 0, desc = 0
  let missingInstrSteps = 0, missingInstrUniq = new Set(), missingDescUniq = new Set()
  for (const ex of exercises) {
    const row = cat[ex.id] || {}
    if (row.name) names++
    if (Array.isArray(row.instructions) && row.instructions.length === (ex.instructions?.length || 0) && row.instructions.length > 0) {
      instr++
    } else if (Array.isArray(ex.instructions)) {
      missingInstrSteps += ex.instructions.length
      for (const s of ex.instructions) if (!cache[s]) missingInstrUniq.add(s)
    }
    if (typeof row.description === 'string' && row.description.trim()) {
      desc++
    } else if (typeof ex.description === 'string' && ex.description.trim()) {
      if (!cache[ex.description]) missingDescUniq.add(ex.description)
    }
  }
  console.log(`=== Status do catálogo pt-BR ===`)
  console.log(`Exercícios totais (sem variantes): ${total}`)
  console.log(`  Nomes:       ${names}/${total} (${((names / total) * 100).toFixed(1)}%)`)
  console.log(`  Instruções:  ${instr}/${total} (${((instr / total) * 100).toFixed(1)}%) — faltam ${total - instr} exercícios (${missingInstrSteps} passos, ${missingInstrUniq.size} únicos sem cache)`)
  console.log(`  Descrições:  ${desc}/${total} (${((desc / total) * 100).toFixed(1)}%) — faltam ${total - desc} exercícios (${missingDescUniq.size} únicas sem cache)`)
  console.log(`Cache local:   ${Object.keys(cache).length} strings traduzidas`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const exercises = loadExercises(args.exercisesDir)
  const cat = loadJson(args.out, {})
  const cache = loadJson(args.cache, {})

  if (args.status) {
    printStatus(exercises, cat, cache)
    return
  }

  const { targetExercises, uniqueStrings, totalMissingInstr, totalMissingDesc } = collectPending(exercises, cat, args)
  const toTranslate = uniqueStrings.filter(s => !cache[s])
  const totalBatches = Math.ceil(toTranslate.length / args.batchSize)
  const totalChars = toTranslate.reduce((acc, s) => acc + s.length, 0)

  console.log(`Exercícios selecionados: ${targetExercises.length} (total faltando no catálogo: ${totalMissingInstr} instr, ${totalMissingDesc} desc)`)
  console.log(`Strings únicas no escopo: ${uniqueStrings.length} | já no cache: ${uniqueStrings.length - toTranslate.length} | a traduzir: ${toTranslate.length}`)
  console.log(`Volume pendente: ~${totalChars.toLocaleString('pt-BR')} caracteres em ${totalBatches} lotes de até ${args.batchSize}`)

  if (args.dryRun) {
    console.log('Modo --dry-run: nenhuma chamada de API realizada.')
    return
  }

  if (toTranslate.length > 0) {
    const { provider, model } = resolveProvider(args)
    console.log(`Provedor: ${provider} | Modelo: ${model} | Concorrência: ${args.concurrency}`)

    const batches = []
    for (let i = 0; i < toTranslate.length; i += args.batchSize) {
      batches.push(toTranslate.slice(i, i + args.batchSize))
    }

    let nextIdx = 0
    let doneBatches = 0
    let warnings = 0

    const worker = async () => {
      while (true) {
        const idx = nextIdx++
        if (idx >= batches.length) break
        const batch = batches[idx]
        const translated = await translateBatchWithRetry(batch, provider, model)
        let batchWarnings = 0
        for (let i = 0; i < batch.length; i++) {
          const issues = validatePair(batch[i], translated[i])
          if (issues.length > 0) {
            batchWarnings++
            warnings++
            console.warn(`  [aviso] "${batch[i].slice(0, 60)}" -> "${translated[i].slice(0, 60)}" (${issues.join(', ')})`)
          }
          cache[batch[i]] = translated[i]
        }
        saveJson(args.cache, cache)
        doneBatches++
        console.log(`[lote ${doneBatches}/${batches.length}] +${batch.length} strings (${batchWarnings} avisos) — cache salvo`)
        if (args.delayMs > 0 && nextIdx < batches.length) await sleep(args.delayMs)
      }
    }

    await Promise.all(Array.from({ length: Math.min(args.concurrency, batches.length) }, worker))
    console.log(`Tradução concluída com ${warnings} aviso(s) de validação.`)
  }

  const applied = applyCacheToCatalogue(exercises, cat, cache, args.strict)
  saveJson(args.out, cat)
  console.log(`Aplicado em ${path.relative(ROOT, args.out)}: +${applied.updatedInstr} instruções, +${applied.updatedDesc} descrições (${applied.flagged} sinalizadas).`)

  if (args.build) {
    console.log('Executando scripts/catalogue/build.mjs...')
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/catalogue/build.mjs')], { cwd: ROOT, stdio: 'inherit' })
  }
}

main().catch(err => {
  console.error('Erro:', err.message)
  process.exit(1)
})

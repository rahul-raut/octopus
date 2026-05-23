import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dir = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dir, '../skills');

const isMock = () => process.env.MOCK_LLM === 'true';
const OLLAMA_BASE = process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1';
const LOCAL_BIG   = process.env.LOCAL_MODEL_BIG   ?? 'gpt-oss:20b';

import { MOCK_RESPONSES } from './mock-responses.js';

function mockResponse(skillName) {
  console.log(`[mock] ${skillName}`);
  const content = MOCK_RESPONSES[skillName] ?? `{"mock":true,"skill":"${skillName}"}`;
  return { content, usage: { inputTokens: 0, outputTokens: 0, model: 'mock' } };
}

let _claude, _openai, _gemini, _ollamaClient;
const claude  = () => (_claude  ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }));
const openai  = () => (_openai  ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY }));
const gemini  = () => (_gemini  ??= new GoogleGenerativeAI(process.env.GOOGLE_API_KEY));
const ollama  = () => (_ollamaClient ??= new OpenAI({ baseURL: OLLAMA_BASE, apiKey: 'ollama' }));

async function loadSkill(skillName) {
  for (const subdir of ['security', 'refactor', '']) {
    const path = subdir
      ? join(SKILLS_DIR, subdir, `${skillName}.md`)
      : join(SKILLS_DIR, `${skillName}.md`);
    try {
      return await readFile(path, 'utf-8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  throw new Error(`Skill prompt not found: ${skillName} (searched security/, refactor/, root in ${SKILLS_DIR})`);
}

/**
 * Claude: reasoning, analysis, triage decisions.
 * Used for: vulnerability-analyst, code-refactorer, test-evaluator, release-notes-writer
 */
export async function askClaude(skillName, userMessage) {
  if (isMock()) return mockResponse(skillName);
  const systemPrompt = await loadSkill(skillName);

  // Use streaming to avoid node-fetch ETIMEDOUT on large responses (16K output tokens
  // can take 5+ minutes; streaming keeps the socket alive with incremental data).
  const maxTokens = skillName === 'code-refactorer' ? 16000 : 8000;
  const stream = claude().messages.stream({
    model: 'claude-sonnet-4-6',
    max_tokens: maxTokens,
    system: systemPrompt,
    messages: [{ role: 'user', content: userMessage }],
  });

  const finalMessage = await stream.finalMessage();
  return {
    content: finalMessage.content[0].text,
    usage: { inputTokens: finalMessage.usage.input_tokens, outputTokens: finalMessage.usage.output_tokens, model: 'claude-sonnet-4-6' },
  };
}

/**
 * Gemini: code review, catching what Claude missed.
 * Used for: code-reviewer
 */
export async function askGemini(skillName, userMessage) {
  if (isMock()) return mockResponse(skillName);
  const systemPrompt = await loadSkill(skillName);

  const model = gemini().getGenerativeModel({ model: 'gemini-2.5-flash' });

  const result = await model.generateContent({
    systemInstruction: systemPrompt,
    contents: [{ role: 'user', parts: [{ text: userMessage }] }],
  });

  const meta = result.response.usageMetadata;
  return {
    content: result.response.text(),
    usage: { inputTokens: meta?.promptTokenCount ?? 0, outputTokens: meta?.candidatesTokenCount ?? 0, model: 'gemini-2.5-flash' },
  };
}

/**
 * GPT: test generation.
 * Used for: test-writer
 */
export async function askGPT(skillName, userMessage) {
  if (isMock()) return mockResponse(skillName);
  const systemPrompt = await loadSkill(skillName);

  const response = await openai().chat.completions.create({
    model: 'o3-mini',
    messages: [
      { role: 'developer', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
  });

  return {
    content: response.choices[0].message.content,
    usage: { inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens, model: 'o3-mini' },
  };
}

/**
 * Orchestrator: always runs on local gpt-oss:20b via Ollama.
 * Drives the agentic loop — decides tool calls and delegations.
 * history: [{ role: 'user'|'assistant', content: string }]
 */
export async function askOrchestrator(systemPrompt, history) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000); // 2 min timeout
  let response;
  try {
    response = await ollama().chat.completions.create({
      model: LOCAL_BIG,
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
      ],
    }, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  const msg = response.choices[0].message;
  return {
    content: msg.content || msg.reasoning || '',
    usage: { inputTokens: response.usage?.prompt_tokens ?? 0, outputTokens: response.usage?.completion_tokens ?? 0, model: LOCAL_BIG },
  };
}

/**
 * Cloud orchestrator: uses Claude instead of local model.
 * Same interface as askOrchestrator — swap in for cost comparison demo.
 */
export async function askCloudOrchestrator(systemPrompt, history) {
  const delays = [5_000, 15_000, 30_000];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 90_000);
      let response;
      try {
        response = await claude().messages.create({
          model: 'claude-opus-4-5',
          max_tokens: 8192,
          system: systemPrompt,
          messages: history,
        }, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      return {
        content: response.content[0].text,
        usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens, model: 'claude-opus-4-5' },
      };
    } catch (err) {
      const isOverloaded = err?.status === 529 || err?.error?.type === 'overloaded_error' || String(err?.message).includes('overloaded');
      const isRateLimit  = err?.status === 429;
      if ((isOverloaded || isRateLimit) && attempt < delays.length) {
        console.warn(`[claude] ${isOverloaded ? 'overloaded' : 'rate_limited'} — waiting ${delays[attempt] / 1000}s before retry ${attempt + 1}/${delays.length}`);
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      throw err;
    }
  }
}

export const ModelRouter = { askClaude, askGemini, askGPT, askOrchestrator, askCloudOrchestrator };

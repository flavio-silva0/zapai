#!/usr/bin/env node
/**
 * scripts/reindex-knowledge-embeddings.cjs
 *
 * Re-indexa os registros existentes de public.knowledge_base usando o modelo
 * padrão gemini-embedding-001 com outputDimensionality=768 e valida a busca
 * vetorial via RPC match_knowledge (HTTP 200).
 *
 * Nunca imprime chaves, tokens ou segredos do .env.
 */

"use strict";

const path = require("node:path");
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const { GoogleGenerativeAI } = require("@google/generative-ai");
const { createClient } = require("@supabase/supabase-js");
const { sanitizeGeminiError } = require("../src/utils/aiMessageSafety");

const EMBEDDING_MODEL = process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001";
const EMBEDDING_DIMENSIONS = Number(process.env.EMBEDDING_DIMENSIONS || 768);

function requireEnv(name) {
  const val = process.env[name];
  if (!val || !String(val).trim()) {
    throw new Error(`Variável obrigatória ausente: ${name}`);
  }
  return String(val).trim();
}

async function embedText(model, text) {
  const cleanText = String(text || "").trim();
  if (!cleanText) {
    throw new Error("Chunk com conteúdo vazio encontrado em knowledge_base.");
  }

  const result = await model.embedContent({
    content: { role: "user", parts: [{ text: cleanText }] },
    outputDimensionality: EMBEDDING_DIMENSIONS,
  }).catch(error => { throw sanitizeGeminiError(error); });

  const values = result?.embedding?.values;
  if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Dimensão inesperada retornada por ${EMBEDDING_MODEL}: ${Array.isArray(values) ? values.length : "null"} (esperado ${EMBEDDING_DIMENSIONS})`
    );
  }

  return `[${values.join(",")}]`;
}

async function main() {
  const supabaseUrl = requireEnv("SUPABASE_URL");
  const serviceKey = requireEnv("SUPABASE_SERVICE_KEY");
  const geminiKey = requireEnv("GEMINI_API_KEY");

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const genAI = new GoogleGenerativeAI(geminiKey);
  const embeddingModel = genAI.getGenerativeModel({ model: EMBEDDING_MODEL });

  const { data: rows, error: fetchError } = await supabase
    .from("knowledge_base")
    .select("id, tenant_id, content")
    .order("created_at", { ascending: true });

  if (fetchError) {
    throw new Error("Falha ao listar knowledge_base.");
  }

  const list = rows || [];
  console.log(`[REINDEX] Modelo=${EMBEDDING_MODEL} Dim=${EMBEDDING_DIMENSIONS} Registros=${list.length}`);

  if (list.length === 0) {
    console.log("[REINDEX] Nenhum registro encontrado em knowledge_base.");
    return;
  }

  let updated = 0;
  for (const row of list) {
    const vectorString = await embedText(embeddingModel, row.content);
    const { error: updateError } = await supabase
      .from("knowledge_base")
      .update({ embedding: vectorString })
      .eq("id", row.id)
      .eq("tenant_id", row.tenant_id);

    if (updateError) {
      throw new Error(`Falha ao atualizar embedding do registro ${row.id}.`);
    }
    updated += 1;
  }

  const sample = list[0];
  const probeVector = await embedText(embeddingModel, sample.content.slice(0, 300));
  const { data: matches, error: rpcError, status } = await supabase.rpc("match_knowledge", {
    query_embedding: probeVector,
    match_threshold: 0.45,
    match_count: 3,
    p_tenant_id: sample.tenant_id,
  });

  if (rpcError) {
    throw new Error("Falha na validação match_knowledge.");
  }

  const topSimilarity = Array.isArray(matches) && matches.length > 0 ? matches[0].similarity : null;
  console.log(
    JSON.stringify({
      ok: true,
      model: EMBEDDING_MODEL,
      dimensions: EMBEDDING_DIMENSIONS,
      updatedCount: updated,
      matchKnowledgeStatus: status ?? 200,
      matchesCount: Array.isArray(matches) ? matches.length : 0,
      topSimilarity,
    })
  );
}

main().catch((err) => {
  console.error(`[REINDEX ERROR] ${err.message}`);
  process.exitCode = 1;
});

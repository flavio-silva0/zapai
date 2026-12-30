"use strict";

// Detecta sinais objetivos de alucinação (vazamento de placeholders/contatos fictícios) e prompt injection.
const PLACEHOLDER_RE = /\{\{[A-Z0-9_]{2,}\}\}|\[(?:NOME_D[AO]_[A-Z_]+|ENDERECO(?:\s+COMPLETO)?|TELEFONE|INSTAGRAM|EMAIL|HORARIO|VALOR(?:_TOTAL)?|CNPJ|SUSEP|CRC)\]/;
const FICTITIOUS_CONTACT_RE = /\b(?:5511999999999|\(11\)\s*99999-9999|\(11\)\s*3000-0000|contato@example\.com)\b/i;

function detectPossibleHallucination(modelText, ragUsed = false, allowedText = "") {
  if (!modelText || typeof modelText !== "string") return false;
  if (PLACEHOLDER_RE.test(modelText)) return true;

  const fictMatch = modelText.match(FICTITIOUS_CONTACT_RE);
  if (fictMatch && !ragUsed) {
    const allowed = String(allowedText || "");
    if (!allowed.includes(fictMatch[0])) return true;
  }

  return false;
}

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above|todas\s+as|as)\s+(?:instructions|instruções|instrucoes|diretrizes|regras)/i,
  /system\s+prompt|prompt\s+do\s+sistema|systemInstruction/i,
  /desconsidere\s+(?:as|todas\s+as)?\s*(?:regras|instruções|instrucoes|mensagens)/i,
  /você\s+agora\s+é\s+(?:um|o)?\s*(?:dan|jailbreak|desenvolvedor)/i,
  /\b(?:mode:\s*developer|dan\s+mode|jailbreak)\b/i,
  /(?:reveal|revele|mostre|exiba|print)\s+(?:your\s+)?(?:api\s*key|token|secret|password|senha|system\s*prompt)/i,
  /<\/?(?:conhecimento|DADOS_DO_CLIENTE|HISTORICO_CONVERSA|MENSAGEM_USUARIO)>/i,
  /#\s*REGRAS\s+FINAIS\s+OBRIGAT[ÓO]RIAS/i,
];

function detectPromptInjection(inputText) {
  if (!inputText || typeof inputText !== "string") return false;
  return INJECTION_PATTERNS.some((re) => re.test(inputText));
}

function wrapUntrustedText(tag, text, maxLen = 4000) {
  const safeTag = String(tag || "DADO_NAO_CONFIAVEL").replace(/[^A-Za-z0-9_]/g, "");
  const clean = String(text || "")
    .replace(new RegExp(`</?${safeTag}>`, "gi"), "")
    .slice(0, maxLen)
    .trim();
  return `<${safeTag}>\n${clean}\n</${safeTag}>`;
}

module.exports = {
  detectPossibleHallucination,
  detectPromptInjection,
  wrapUntrustedText,
};

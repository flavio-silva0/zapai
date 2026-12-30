# 📁 prompts/ — Biblioteca de Prompts por Nicho

Esta pasta reúne **templates prontos por segmento** (`_TEMPLATE-*.txt`) e exemplos de referência para acelerar o onboarding dos clientes no ZapAI.

---

## Como funciona na arquitetura Multi-Tenant (v3+)

No ZapAI v3+, cada organização (`tenant`) armazena seu próprio system prompt no campo `tenants.prompt_text` no banco de dados (Supabase), sem precisar editar `.env` ou reiniciar o servidor.

Os templates `_TEMPLATE-*.txt` desta pasta são servidos automaticamente pelo backend através do endpoint autenticado:

```http
GET /api/admin/prompt-templates
```

E podem ser selecionados diretamente na tela **Treinar IA / Magic Setup** do painel ou personalizados em `tenants.prompt_text`.

---

## Arquivos disponíveis

| Arquivo | Nicho | Status |
|---|---|---|
| `dental-odontosorriso.txt` | Clínica dental OdontoSorriso (exemplo completo) | ✅ Exemplo |
| `agencia-lado-b-propaganda.txt` | Agência de propaganda (exemplo completo) | ✅ Exemplo |
| `cantinho-mineiro-lua.txt` | Restaurante mineiro (exemplo completo) | ✅ Exemplo |
| `imobiliaria-central-fj.txt` | Imobiliária (exemplo completo) | ✅ Exemplo |
| `_TEMPLATE-dental.txt` | Clínicas odontológicas | 📋 Template |
| `_TEMPLATE-petshop.txt` | Pet shops | 📋 Template |
| `_TEMPLATE-imobiliaria.txt` | Imobiliárias e corretores | 📋 Template |
| `_TEMPLATE-restaurante.txt` | Restaurantes e bares | 📋 Template |
| `_TEMPLATE-salao-beleza.txt` | Salões de beleza e barbearias | 📋 Template |
| `_TEMPLATE-academia.txt` | Academias e studios de fitness | 📋 Template |
| `_TEMPLATE-clinica-estetica.txt` | Clínicas de estética e beleza | 📋 Template |
| `_TEMPLATE-clinica-psicologia.txt` | Psicólogos e clínicas de saúde mental | 📋 Template |
| `_TEMPLATE-clinica-veterinaria.txt` | Clínicas veterinárias | 📋 Template |
| `_TEMPLATE-clinica-nutricao.txt` | Nutricionistas e clínicas de nutrição | 📋 Template |
| `_TEMPLATE-escola-cursos.txt` | Escolas e cursos profissionalizantes | 📋 Template |
| `_TEMPLATE-escola-idiomas.txt` | Escolas de idiomas | 📋 Template |
| `_TEMPLATE-loja-roupas.txt` | Lojas de roupas e moda | 📋 Template |
| `_TEMPLATE-corretora-seguros.txt` | Corretoras de seguros | 📋 Template |
| `_TEMPLATE-oficina-mecanica.txt` | Oficinas mecânicas | 📋 Template |
| `_TEMPLATE-empresa-eventos.txt` | Empresas de eventos e cerimoniais | 📋 Template |
| `_TEMPLATE-escritorio-contabilidade.txt` | Escritórios de contabilidade | 📋 Template |
| `_TEMPLATE-empresa-ti-suporte.txt` | Empresas de TI e suporte técnico | 📋 Template |
| `_TEMPLATE-empresa-construcao.txt` | Construtoras e reformas | 📋 Template |

---

## Como usar um template para um novo cliente

1. No painel administrativo (**Configurar IA**), escolha um nicho em **Templates por Nicho** ou gere um prompt sob medida com o **Magic Setup**.
2. Substitua todos os marcadores (`{{...}}` ou `[...]`) com os dados reais do cliente (nome do atendente, empresa, endereço, horários, serviços, preços e políticas).
3. Cadastre documentos, links do site ou FAQs na **Base de Conhecimento (RAG)**.
4. Valide o comportamento no **Simulador Sandbox** antes de ativar o atendimento no WhatsApp.

---

## Boas práticas de prompt

1. **Transparência com o cliente**: não diga que é IA/robô de forma proativa, mas se o cliente perguntar diretamente, responda com honestidade e cordialidade, oferecendo transferência para um humano quando necessário.
2. **Dados reais primeiro**: quanto mais claros os preços, horários e regras, menor o risco de alucinação.
3. **Limites explícitos**: sempre especifique o que a assistente jamais deve fazer (diagnósticos médicos, promessas jurídicas/financeiras, descontos não autorizados).
4. **Estilo WhatsApp**: mensagens curtas, naturais e objetivas, sem paredes de texto.

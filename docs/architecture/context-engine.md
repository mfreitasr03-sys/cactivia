# Context Engine — especificação

> Status: **proposta aprovada**; v1 definida para a Etapa 2 ([`../development/etapa-2.md`](../development/etapa-2.md)) · Componente central do produto.

> **v1 (Etapa 2, D9):** apenas os passos determinísticos do pipeline (§3: passos 1, 2, 5, 6, 7 e 8). O passo 3 (extração de texto livre) não é executado na v1 (SLOP-03): a porta `LlmProvider` e o `FakeLlm` ficam preservados como contrato/fixture de teste; provedor real só no PR 2.10, após PD-08 e PD-15. Sem LLM, notas livres não geram fatos nem inferências.

## 1. Propósito

Transformar o histórico bruto de um registro em um **pacote de contexto estruturado e verificável** e decidir **como** retomar a conversa: contextual, parcialmente contextual ou neutra.

O Context Engine **não** decide se o contato pode ser abordado (isso é do `policy`) e **não** envia nada (isso é do `messaging`). Ele é independente de conectores de CRM e de canais: só conhece o modelo canônico.

## 2. Responsabilidades (do briefing)

| # | Responsabilidade | Como |
|---|---|---|
| 1 | Receber registros e históricos | Lê `contacts`, `companies`, `deals`, `timeline_events` via API pública de `records`/`history` |
| 2 | Normalizar fontes diferentes | Já feito na ingestão; o engine só vê o modelo canônico |
| 3 | Reconstruir a linha do tempo | Ordenação + agrupamento por oportunidade (determinístico) |
| 4 | Identificar o estágio da negociação | Regras sobre campos estruturados; IA só para texto livre |
| 5 | Identificar informações ausentes | Checklist determinístico → `unknowns` |
| 6 | Avaliar suficiência e confiabilidade | Rubrica determinística (§5) |
| 7 | Diferenciar fatos de inferências | Estrutura de dados separada (§4) |
| 8 | Selecionar a estratégia de retomada | Tabela de decisão (§6) |
| 9 | Contextual / parcial / neutra | Saída `strategy` |
| 10 | Fornecer contexto ao agente executor | `ContextPackage` versionado |

## 3. Pipeline

```mermaid
flowchart TD
  A[Registro canônico + timeline] --> B[1. Montar timeline<br/>determinístico]
  B --> C[2. Fatos estruturados<br/>determinístico]
  B --> D[3. Extração de texto livre<br/>LLM, saída validada]
  D --> E[4. Verificação de evidência<br/>cada item aponta para evento existente]
  C --> F[5. Estágio + tipo de interrupção]
  E --> F
  F --> G[6. Desconhecidos<br/>checklist]
  G --> H[7. Suficiência<br/>rubrica determinística]
  H --> I[8. Estratégia<br/>tabela de decisão]
  I --> J[ContextPackage → context_snapshots]
```

- Os passos 1, 2, 5 (quando há campos estruturados), 6, 7 e 8 são **determinísticos**.
- O passo 3 usa LLM **somente** sobre texto livre (notas de vendedor, corpo de e-mails, transcrições) e retorna itens com `evidence_event_ids` obrigatórios.
- O passo 4 descarta qualquer item extraído cujo evento de evidência não exista ou não contenha o trecho citado (verificação por substring/normalização). Itens descartados viram registro de qualidade, não fatos.
- Se o LLM falhar ou estiver indisponível, o engine segue apenas com fatos estruturados — no pior caso, cai para `neutral`. **O engine nunca bloqueia por falha de IA.**

## 4. Contrato de saída — `ContextPackage`

```ts
type ContextPackage = {
  engineVersion: string;            // ex.: "context@1.0.0"
  contactId: string;
  universe: "customer" | "lead";
  timeline: TimelineItem[];         // resumo ordenado (para UI e auditoria)
  facts: Fact[];
  inferences: Inference[];
  unknowns: Unknown[];
  stage: NegotiationStage;          // §4.1
  interruption: InterruptionType;   // §4.1
  sufficiency: { level: "sufficient" | "partial" | "insufficient"; score: number; breakdown: Record<string, number> };
  strategy: "contextual" | "partial_contextual" | "neutral";
  strategyReason: string;           // gerado por regra, legível
  usableForMessage: { factIds: string[]; inferenceIds: string[] };
};

type Fact = {
  id: string;
  kind: "last_interaction" | "product_interest" | "proposal_sent" | "loss_reason" | "purchase" | "meeting" | "owner" | "other";
  statement: string;                // frase neutra, ex.: "Proposta enviada em 2025-03-10"
  value?: unknown;                  // dado estruturado
  evidence: { type: 'timeline_event' | 'deal' | 'field_observation' | 'contact' | 'company'; id: string }[]; // obrigatório, ≥ 1 (D-2 da 2.8)
  origin: "structured" | "extracted";
};

type Inference = {
  id: string;
  statement: string;                // ex.: "Provável objeção de preço"
  rationale: string;
  evidence: { type: string; id: string }[]; // evidência tipada (D-2 da 2.8)
  confidence: number;               // 0..1
  usableInMessage: boolean;         // decidido por regra (§7)
};

type Unknown = { field: string; impact: "high" | "medium" | "low" };
```

### 4.1 Estágios e tipos de interrupção (iniciais)

| `universe` | `interruption` |
|---|---|
| `lead` | `never_contacted`, `contacted_no_progress`, `negotiation_no_proposal`, `proposal_no_response`, `proposal_rejected`, `deal_lost`, `stopped_responding`, `unknown` |
| `customer` | `inactive_customer`, `renewal_due`, `repurchase_window`, `cross_sell`, `relationship_lapsed`, `unknown` |

Derivação primeiro por campos estruturados (`deals.status`, `deals.stage`, evento `proposal`, `purchase`, datas). LLM só sugere quando os campos não resolvem — e a sugestão entra como **inferência**, não como fato.

## 5. Rubrica de suficiência (proposta inicial, a calibrar)

Pontuação determinística de 0 a 100:

| Sinal | Pontos |
|---|---|
| Ao menos uma interação registrada com data | 20 |
| Última interação com conteúdo (resumo/corpo), não só data | 15 |
| Oportunidade com etapa ou status conhecido | 15 |
| Produto/serviço de interesse identificado | 15 |
| Motivo de perda ou resultado do último contato registrado | 15 |
| Proposta ou compra registrada com data | 10 |
| Responsável comercial identificado | 5 |
| Consistência: sem conflitos entre fontes (ex.: dois status diferentes) | 5 |

| Faixa | Nível |
|---|---|
| ≥ 60 **e** ao menos 1 fato de conteúdo (produto, proposta, motivo, compra) | `sufficient` |
| 25–59, ou ≥ 60 sem fato de conteúdo | `partial` |
| < 25 | `insufficient` |

Os pesos ficam em configuração versionada (`engineVersion`), para que mudanças sejam rastreáveis e comparáveis no conjunto de avaliação.

## 6. Seleção de estratégia

| Suficiência | Estratégia | Pode usar |
|---|---|---|
| `sufficient` | `contextual` | Fatos + inferências com `usableInMessage = true` |
| `partial` | `partial_contextual` | **Somente fatos** |
| `insufficient` | `neutral` | Modelo neutro aprovado + variáveis simples (`nome`, `empresa`) |

Regras adicionais (sobrepõem a tabela):
- Dados sensíveis (lista provisória em `etapa-2.md` §8: reclamação, disputa, cobrança, cancelamento por insatisfação, saúde, colunas marcadas) → no máximo `partial_contextual`, revisão humana obrigatória, mesmo em Nível 2/3. Eventos sensíveis **não** geram inferências, **não** entram na prioridade nem em prompts; podem aparecer como fato apenas na tela, com aviso (D13).
- Sem modelo neutro aprovado para o canal → candidato não pode seguir na estratégia `neutral`; fica bloqueado com motivo `missing_neutral_template`.
- A campanha pode forçar `neutral` para todos (modo conservador).

### 6.1 Canais com template obrigatório (WhatsApp)

A estratégia não muda por causa do canal; o que muda é a forma de aplicá-la. Fora da janela de atendimento, `messaging` escolhe um template aprovado compatível com a estratégia e preenche os parâmetros permitidos somente com fatos/inferências utilizáveis, com fallback em cascata (contextual → parcial → neutro). Detalhes em [`whatsapp.md`](whatsapp.md) §3.

## 7. Regras para uso de inferências na mensagem

Uma inferência só fica `usableInMessage = true` se:
1. `confidence ≥ 0.75` (configurável);
2. tem ao menos uma evidência verificada;
3. não é de categoria proibida em mensagem: motivos de perda **inferidos** (só motivos **registrados** podem ser mencionados), avaliações sobre a pessoa, suposições financeiras.

Mesmo utilizável, a inferência **nunca** é afirmada como fato na mensagem; serve para escolher ângulo/tom (ex.: oferecer condições, em vez de dizer "você achou caro").

## 8. Verificação da mensagem gerada (*claim check*)

Antes de qualquer envio ou aprovação:

1. **Determinístico**: a mensagem não pode conter datas, valores, percentuais, nomes de produtos ou pessoas que não estejam nos fatos usados ou nas variáveis do modelo. Detecção por extração de entidades simples (regex de datas/valores + listas conhecidas).
2. **LLM verificador** (modelo diferente ou prompt independente): lista cada afirmação da mensagem e aponta o fato de suporte; afirmação sem suporte → reprovada.
3. Reprovada → nova geração (máx. 2) → se ainda falhar, rebaixa para `neutral` e registra o motivo.

O resultado fica em `message_drafts.claims_check` e é visível na tela de aprovação.

## 9. Avaliação e qualidade

- Conjunto *golden* versionado em `packages/core/src/context/__eval__/` com históricos anonimizados ou sintéticos cobrindo: CRM completo, parcial, vazio, contraditório, só notas livres, cliente × lead.
- Métricas obrigatórias por versão:
  - acerto do nível de suficiência;
  - **taxa de fatos não suportados = 0** (critério de bloqueio de release);
  - acerto de estratégia;
  - taxa de reprovação no *claim check*.
- Rodado em CI quando arquivos de `context/` ou prompts mudam.

## 10. Priorização v1 (Etapa 2, D10)

Calculada em `recovery` sobre o `ContextPackage` e a elegibilidade; determinística, versionada (`priority@1`) e reproduzível (mesma entrada → mesma ordem, desempate por id).

| Fator (pesos a calibrar) | Origem |
|---|---|
| Recência da última interação (faixas) | Fato `last_interaction` |
| Estágio alcançado (proposta > negociação > contato) | `stage` / `interruption` |
| Valor da oportunidade relativo à base da organização | `deals.amount` |
| Cliente: tempo desde a última compra | Fato `purchase` |
| Suficiência do contexto | `sufficiency.level` |

- Só candidatos **elegíveis** recebem prioridade; bloqueados ficam sem nota e com motivo.
- Cada candidato guarda os fatores e seus pontos (`priority_factors`), exibidos na tela.
- Dados sensíveis e inferências nunca entram no cálculo. IA, quando existir, entra como fator de peso limitado e nunca altera elegibilidade.

## 11. Interfaces

```ts
// Etapa 2.8 (D-1): snapshot ancorado em (organização, contato), sem
// campaignId — campanha/candidato nascem na 2.9 e referenciam o snapshot.
buildContextSnapshot(tx, organizationId, { contactId, asOf }): Promise<{ snapshotId, package, reused }>
getLatestContextSnapshot(tx, { contactId }): Promise<Snapshot | null>
```

Persistência: cada construção gera (ou reutiliza, por fingerprint) um `context_snapshots` imutável vinculado ao contato; o candidato da 2.9 guarda a referência ao snapshot usado. `ai_invocations` nasce na 2.10.

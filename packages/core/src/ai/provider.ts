/**
 * Etapa 2.8 / D9 / D-7 — porta `LlmProvider` e `FakeLlm`, e nada além disso.
 *
 * Nenhum adapter real, chave, prompt ou `ai_invocations` nesta etapa:
 * provedor real só na 2.10, após PD-08/PD-15. Na v1 o pipeline aceita um
 * extrator opcional com padrão no-op e **descarta** qualquer item extraído
 * (fato/inferência de texto livre nasce na 2.10, após a verificação de
 * evidência do passo 4 de docs/architecture/context-engine.md §3). A porta
 * existe para provar a fronteira: extrator que devolve item sem evidência
 * ou de evento sensível não produz fato.
 */

export interface ExtractionEventRef {
  id: string;
  type: string;
  occurredAt: string;
}

export interface ExtractedItem {
  kind: string;
  statement: string;
  /** Evidência obrigatória por contrato; item sem evidência é descartado. */
  evidenceEventIds: string[];
  confidence: number;
}

export interface LlmProvider {
  extract(input: { events: ExtractionEventRef[] }): Promise<ExtractedItem[]>;
}

/** Fake determinístico: vazio por padrão, ou fixtures declaradas em teste. */
export class FakeLlm implements LlmProvider {
  constructor(private readonly items: ExtractedItem[] = []) {}

  async extract(): Promise<ExtractedItem[]> {
    return this.items.map((i) => ({ ...i, evidenceEventIds: [...i.evidenceEventIds] }));
  }
}

/** Extrator padrão da v1: não extrai nada. */
export const NOOP_EXTRACTOR: LlmProvider = new FakeLlm();

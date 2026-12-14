/**
 * Etapa 2.8 / D9 / D-7 — porta `LlmProvider` e `FakeLlm`, e nada além disso.
 *
 * Nenhum adapter real, chave, prompt ou `ai_invocations` nesta etapa:
 * provedor real só na 2.10, após PD-08/PD-15. Na v1 o pipeline **não
 * chama** extrator algum (SLOP-03): a porta e o `FakeLlm` ficam
 * preservados como contrato e fixture de teste da decisão D-7, sem uso
 * operacional. Fato/inferência de texto livre nasce na 2.10, após a
 * verificação de evidência do passo 4 de
 * docs/architecture/context-engine.md §3.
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

import { CONTEXT_ENGINE_VERSION } from './types';

/**
 * Configuração versionada do engine (D-4): rubrica de
 * docs/architecture/context-engine.md §5 adotada como `context@1.0.0`.
 * Qualquer mudança de peso, limiar ou teto exige nova `engineVersion` e
 * reavaliação no conjunto de referência — nunca ajuste silencioso.
 */
export interface ContextEngineConfig {
  engineVersion: typeof CONTEXT_ENGINE_VERSION;
  rubric: {
    interactionDated: number;
    lastInteractionContent: number;
    opportunityStage: number;
    productInterest: number;
    lossOrOutcome: number;
    proposalOrPurchase: number;
    owner: number;
    consistency: number;
  };
  thresholds: { sufficient: number; partial: number };
  /** Teto de itens da timeline resumida no pacote (contagem total à parte). */
  timelineLimit: number;
  /** Limiares de "há quanto tempo" da derivação de interrupção (dias). */
  interruptionDays: {
    proposalNoResponse: number;
    stoppedResponding: number;
    inactiveCustomer: number;
    relationshipLapsed: number;
  };
}

export const CONTEXT_CONFIG_V1: ContextEngineConfig = {
  engineVersion: CONTEXT_ENGINE_VERSION,
  rubric: {
    interactionDated: 20,
    lastInteractionContent: 15,
    opportunityStage: 15,
    productInterest: 15,
    lossOrOutcome: 15,
    proposalOrPurchase: 10,
    owner: 5,
    consistency: 5,
  },
  thresholds: { sufficient: 60, partial: 25 },
  timelineLimit: 100,
  interruptionDays: {
    proposalNoResponse: 7,
    stoppedResponding: 30,
    inactiveCustomer: 180,
    relationshipLapsed: 365,
  },
};

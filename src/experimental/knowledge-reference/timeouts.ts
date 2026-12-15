/** Phase 7D: typed timeout evidence for a Reference stage. Raised only for the SDK's own timeout (an APIConnectionTimeoutError
 * instance) or for this engine's own owned stage deadline. Never inferred from the clock alone, so an unrelated provider error close to
 * a deadline stays a provider error. Content-free: carries no request, response or customer text. */
export type ReferenceTimeoutSource = 'sdk' | 'stage_deadline';
export class ReferenceStageTimeout extends Error {
  constructor(readonly source: ReferenceTimeoutSource, options?: { cause?: unknown }) {
    super(source === 'sdk' ? 'reference_provider_timeout' : 'reference_stage_deadline', options);
    this.name = 'ReferenceStageTimeout';
  }
}

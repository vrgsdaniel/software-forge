import type { AutoReviewState } from './auto-review';
import type { ReviewAttempt } from './reviews';

type Phase = AutoReviewState['phase'];
type Store = {
  get(taskId: string): AutoReviewState | null;
  begin(taskId: string): AutoReviewState | null;
  transition(taskId: string, attemptId: string, from: Phase, to: Phase, reason?: string | null): boolean;
};
type Dependencies = {
  store: Store;
  task(taskId: string): {state:string} | null;
  review(taskId: string, attemptId: string): Pick<ReviewAttempt, 'state' | 'outcome' | 'launchError'> | null;
  capacity(): boolean;
  launch(taskId: string, attemptId: string): Promise<void>;
  verify(taskId: string, attemptId: string): Promise<void>;
  feedback(taskId: string, attemptId: string): Promise<void>;
};

/** Advance a single opted-in round; external actions have durable IDs and are never replayed after an uncertain launch. */
export async function advanceAutomaticReview(taskId: string, deps: Dependencies): Promise<void> {
  let state = deps.store.get(taskId);
  if (!state?.enabled || state.phase === 'finished' || state.phase === 'blocked') return;
  if (state.phase === 'pending') {
    if (deps.task(taskId)?.state !== 'reported' || !deps.capacity()) return;
    state = deps.store.begin(taskId);
    if (!state?.enabled || !state.attemptId || !deps.store.transition(taskId, state.attemptId, 'pending', 'launching')) return;
    state = deps.store.get(taskId);
  }
  if (!state?.enabled || !state.attemptId) return;
  const attempt = state.attemptId;
  const block = (from: Phase, reason: string) => deps.store.transition(taskId, attempt, from, 'blocked', reason);
  if (state.phase === 'launching') {
    let review = deps.review(taskId, attempt);
    if (!review) {
      if (!deps.capacity()) return;
      try { await deps.launch(taskId, attempt); }
      catch (error) {
        if (error instanceof Error && error.message === 'No review capacity is available.') return;
        block('launching', error instanceof Error ? error.message : 'Review launch was not confirmed.');
        return;
      }
      review = deps.review(taskId, attempt);
    }
    if (!review || review.state === 'launching') return;
    if (review.state === 'unconfirmed' || review.state === 'failed' || review.state === 'stale') {
      block('launching', review.launchError ?? `Review is ${review.state}.`);
      return;
    }
    if (!deps.store.transition(taskId, attempt, 'launching', 'waiting')) return;
    state = deps.store.get(taskId);
  }
  if (!state?.enabled) return;
  if (state.phase === 'waiting') {
    const review = deps.review(taskId, attempt);
    if (!review || review.state === 'unconfirmed' || review.state === 'failed' || review.state === 'stale') {
      block('waiting', review?.launchError ?? 'Review evidence is unavailable or stale.');
      return;
    }
    if (review.state !== 'reported') return;
    if (review.outcome === 'no_findings') {
      try { await deps.verify(taskId, attempt); }
      catch (error) {
        block('waiting', error instanceof Error ? error.message : 'Review evidence is unavailable.');
        return;
      }
      deps.store.transition(taskId, attempt, 'waiting', 'finished');
      return;
    }
    if (review.outcome !== 'changes_requested') {
      block('waiting', 'Review outcome is unavailable.');
      return;
    }
    if (!deps.store.transition(taskId, attempt, 'waiting', 'feedback')) return;
    state = deps.store.get(taskId);
  }
  if (!state?.enabled || state.phase !== 'feedback') return;
  try { await deps.feedback(taskId, attempt); }
  catch (error) { block('feedback', error instanceof Error ? error.message : 'Feedback delivery was not confirmed.'); }
}

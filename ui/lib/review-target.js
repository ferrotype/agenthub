/** The Git readers need both a recorded commit and its owning execution. */
export const reviewTarget = (runId, review) => (review?.git?.commit || review?.legacyGit?.commit) && review.executionId ? `${runId}/${review.executionId}` : null;

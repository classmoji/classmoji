BEGIN;

-- One saved result per attempt of a CI run, so two deliveries of the same
-- report cannot both be saved. Rows from before the column have no attempt,
-- and a unique index treats those as distinct.
CREATE UNIQUE INDEX "autograding_results_git_repo_id_commit_sha_run_id_run_attem_key" ON "autograding_results"("git_repo_id", "commit_sha", "run_id", "run_attempt");

COMMIT;

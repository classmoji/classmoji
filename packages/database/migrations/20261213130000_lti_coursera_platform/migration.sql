BEGIN;

-- Coursera: one platform for every Coursera course (each course is its own
-- install). Its URLs are Coursera's LTI 1.3 endpoints: the token service on
-- api.coursera.org, the grade services (and so the API origin a bearer goes
-- to) on www.coursera.org. The replay check is
-- left for a platform admin (Ops → LTI), so no install of it is approved
-- before that check.
INSERT INTO "lti_platforms" ("id", "name", "issuer", "auth_url", "keys_url", "multi_tenant", "api_origin", "token_url", "kind")
VALUES (
    gen_random_uuid()::text,
    'Coursera',
    'https://coursera.org',
    'https://api.coursera.org/api/lti/auth/token',
    'https://api.coursera.org/api/lti/keyset',
    false,
    'https://www.coursera.org',
    'https://api.coursera.org/api/lti/auth/accessToken',
    'coursera'
)
ON CONFLICT ("issuer") DO NOTHING;

COMMIT;

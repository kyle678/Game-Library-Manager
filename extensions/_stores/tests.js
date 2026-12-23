// Test servers, betas and the like, which stores list as games of their own.
const TEST_NAME = /\b(test(ing)? (server|branch|realm)|public test(ing)?|experimental server|play ?test|(closed|open|public|technical|balance) (beta|alpha)|beta test)\b|(\s[-–]\s+|:\s*|\()test\)?$|(\s[-–:]\s*|\s\(?)beta\)?$|[a-z0-9]Beta$/;

/** Is this name a test server, beta or playtest rather than the game itself? */
const isTestName = name => TEST_NAME.test(name) || TEST_NAME.test(String(name).toLowerCase());

module.exports = { isTestName };

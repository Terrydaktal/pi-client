# Pi client development

This is the source checkout for the shared Pi client. Run its local
verification suite before changing the shipped tool registry or SDK patches.
Use disposable sessions and simulated backends for tests. aimgr owns GPU
lifecycle and worker deployment. Pi consumes its managed model catalogue.

Do not commit or push unless the user explicitly asks. Do not reset or check
out over existing changes. Keep private session data, derived indexes, and
build output out of version control.

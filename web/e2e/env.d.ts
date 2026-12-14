// The e2e code reads only environment variables from Node; declaring just that avoids adding
// @types/node to the UI project.
declare const process: { env: Record<string, string | undefined> };

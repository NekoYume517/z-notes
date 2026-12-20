/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Build-time default sync server address for the login gate. */
  readonly VITE_DEFAULT_SERVER_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

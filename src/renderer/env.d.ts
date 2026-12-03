declare module '*.module.css' {
  const classes: { readonly [key: string]: string }
  export default classes
}

interface ImportMetaEnv {
  /** "1" when ORBIT_FIXTURES=1 (or VITE_ORBIT_FIXTURES=1) was set for the renderer dev server. */
  readonly VITE_ORBIT_FIXTURES?: string
}

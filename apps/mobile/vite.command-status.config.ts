import base from './vite.harness.config'

export default async () => {
  const config = await base()
  return {
    ...config,
    optimizeDeps: { ...config.optimizeDeps, entries: ['command-status-harness.html'] },
    server: { port: 8094, strictPort: true },
  }
}

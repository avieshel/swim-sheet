import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { execSync } from 'node:child_process'

function getGitCommit(): string {
  const envCommit = process.env.VITE_GIT_COMMIT?.trim() || process.env.GIT_COMMIT?.trim()
  if (envCommit) return envCommit
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf-8' }).trim()
  } catch {
    return 'dev'
  }
}

export default defineConfig({
  plugins: [react()],
  define: {
    'import.meta.env.VITE_GIT_COMMIT': JSON.stringify(getGitCommit()),
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: ['tests/**', 'src/tests/**', 'node_modules/**'],
  },
})

// The production Bun.Terminal behavior matrix, on real PTYs (integration lane).
import { describe, expect, it } from 'vitest'
import { bunTerminalBackend } from '../../src/backends/bun-terminal-backend'
import { ptyBehaviorSpec } from './spec'

ptyBehaviorSpec({ describe, it, expect }, bunTerminalBackend)

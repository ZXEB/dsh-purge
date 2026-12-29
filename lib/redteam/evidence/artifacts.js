/**
 * Content-addressed / atomic run evidence store inside `<engagement>/runs/<run_id>/`.
 * Always persists FULL raw stdout/stderr BEFORE parsing (supports streaming raw files
 * so `max_output_bytes` only bounds the model preview, never truncates evidence).
 * Recursively redacts request.json and command display.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ExecutionError, redactText, redactValue } from '../execution/errors.js'

export function assertWithinDir(baseDir, candidatePath) {
  const base = path.resolve(baseDir)
  const target = path.resolve(candidatePath)
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new ExecutionError('invalid-input', `Path escapes engagement boundary: ${candidatePath}`)
  }
  return target
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}`)
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8')
  try {
    fs.writeFileSync(tmp, buf)
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
  return { path: filePath, size: buf.length, sha256 }
}

export function hashAndCopyFile(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  const tmp = path.join(path.dirname(destPath), `.tmp-${process.pid}-${crypto.randomUUID()}`)
  const hash = crypto.createHash('sha256')
  const inFd = fs.openSync(srcPath, 'r')
  const outFd = fs.openSync(tmp, 'w')
  const chunk = Buffer.allocUnsafe(64 * 1024)
  let total = 0
  try {
    let n = 0
    while ((n = fs.readSync(inFd, chunk, 0, chunk.length, null)) > 0) {
      const slice = n === chunk.length ? chunk : chunk.subarray(0, n)
      hash.update(slice)
      fs.writeSync(outFd, slice)
      total += n
    }
  } finally {
    fs.closeSync(inFd)
    fs.closeSync(outFd)
  }
  fs.renameSync(tmp, destPath)
  return { path: destPath, size: total, sha256: hash.digest('hex') }
}

export function truncateForModel(rawBuffer, maxBytes = 65536) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(String(rawBuffer ?? ''), 'utf8')
  if (buf.length <= maxBytes) {
    return { text: buf.toString('utf8'), truncated: false, total_bytes: buf.length, shown_bytes: buf.length }
  }
  const head = buf.subarray(0, maxBytes).toString('utf8')
  return {
    text: `${head}\n...[truncated: ${buf.length - maxBytes} bytes omitted; full output preserved in artifact]`,
    truncated: true,
    total_bytes: buf.length,
    shown_bytes: maxBytes,
  }
}

export class EvidenceWriter {
  constructor(engagementDir) {
    this.engagementDir = path.resolve(engagementDir)
    this.runsDir = path.join(this.engagementDir, 'runs')
  }

  runDirOf(runId) {
    const safeId = String(runId || '').replace(/[^a-zA-Z0-9._-]/g, '_')
    if (!safeId) throw new ExecutionError('invalid-input', 'run_id is required')
    return assertWithinDir(this.runsDir, path.join(this.runsDir, safeId))
  }

  writeRunArtifacts(request, raw = {}, parsedResult = null) {
    const runDir = this.runDirOf(request.run_id)
    const artifactsDir = path.join(runDir, 'artifacts')
    fs.mkdirSync(artifactsDir, { recursive: true })

    // Recursively redact request payload (never persist raw tokens/passwords in request.json)
    const safeReq = redactValue({
      task_id: request.task_id,
      run_id: request.run_id,
      engagement_id: request.engagement_id,
      adapter: request.adapter,
      adapter_version: request.adapter_version,
      capability: request.capability,
      input: request.input,
      execution: request.execution,
      context: {
        ...request.context,
        env_refs: Array.isArray(request.context?.env_refs) ? request.context.env_refs : [],
      },
    })
    const reqMeta = atomicWriteFile(path.join(runDir, 'request.json'), JSON.stringify(safeReq, null, 2) + '\n')

    const cmdDisplay = redactText(raw.commandDisplay ?? '')
    const cmdMeta = atomicWriteFile(path.join(runDir, 'command.redacted.txt'), cmdDisplay + '\n')

    const stdoutPath = path.join(runDir, 'stdout.bin')
    const stderrPath = path.join(runDir, 'stderr.bin')
    const outMeta = raw.stdoutFile && fs.existsSync(raw.stdoutFile)
      ? hashAndCopyFile(raw.stdoutFile, stdoutPath)
      : atomicWriteFile(stdoutPath, Buffer.isBuffer(raw.stdout) ? raw.stdout : Buffer.from(String(raw.stdout ?? ''), 'utf8'))
    const errMeta = raw.stderrFile && fs.existsSync(raw.stderrFile)
      ? hashAndCopyFile(raw.stderrFile, stderrPath)
      : atomicWriteFile(stderrPath, Buffer.isBuffer(raw.stderr) ? raw.stderr : Buffer.from(String(raw.stderr ?? ''), 'utf8'))

    const casStdout = path.join(artifactsDir, outMeta.sha256)
    const casStderr = path.join(artifactsDir, errMeta.sha256)
    if (!fs.existsSync(casStdout)) hashAndCopyFile(stdoutPath, casStdout)
    if (!fs.existsSync(casStderr)) hashAndCopyFile(stderrPath, casStderr)

    const artifacts = [
      this._record(runDir, reqMeta, 'application/json', 'request'),
      this._record(runDir, cmdMeta, 'text/plain', 'command'),
      this._record(runDir, { path: casStdout, size: outMeta.size, sha256: outMeta.sha256 }, 'application/octet-stream', 'stdout'),
      this._record(runDir, { path: casStderr, size: errMeta.size, sha256: errMeta.sha256 }, 'application/octet-stream', 'stderr'),
    ]

    if (Array.isArray(raw.extraArtifacts)) {
      for (const extra of raw.extraArtifacts) {
        const buf = Buffer.isBuffer(extra.content) ? extra.content : Buffer.from(String(extra.content ?? ''), 'utf8')
        const sha = crypto.createHash('sha256').update(buf).digest('hex')
        const target = assertWithinDir(artifactsDir, path.join(artifactsDir, sha))
        if (!fs.existsSync(target)) atomicWriteFile(target, buf)
        artifacts.push(this._record(
          runDir,
          { path: target, size: buf.length, sha256: sha },
          extra.mime || 'application/octet-stream',
          extra.label || 'artifact',
        ))
      }
    }

    const observations = Array.isArray(parsedResult?.observations) ? parsedResult.observations : []
    const obsMeta = atomicWriteFile(path.join(runDir, 'observations.json'), JSON.stringify(redactValue(observations), null, 2) + '\n')
    artifacts.push(this._record(runDir, obsMeta, 'application/json', 'observations'))

    const maxPreview = Number(request.execution?.max_output_bytes) || 65536
    let preview = parsedResult?.preview || null
    if (!preview) {
      const fd = fs.openSync(stdoutPath, 'r')
      const take = Math.min(outMeta.size, maxPreview)
      const head = Buffer.allocUnsafe(take)
      try { if (take > 0) fs.readSync(fd, head, 0, take, 0) } finally { fs.closeSync(fd) }
      preview = {
        text: take < outMeta.size
          ? `${head.toString('utf8')}\n...[truncated: ${outMeta.size - take} bytes omitted; full output preserved in artifact]`
          : head.toString('utf8'),
        truncated: take < outMeta.size,
        total_bytes: outMeta.size,
        shown_bytes: take,
      }
    }

    const finalResult = parsedResult ? {
      ...parsedResult,
      command: { ...parsedResult.command, display: cmdDisplay },
      stdout_ref: `artifacts/${outMeta.sha256}`,
      stderr_ref: `artifacts/${errMeta.sha256}`,
      metrics: {
        ...(parsedResult.metrics || {}),
        stdout_bytes: outMeta.size,
        stderr_bytes: errMeta.size,
        preview_truncated: Boolean(preview?.truncated),
      },
      preview,
      artifacts,
    } : null

    if (finalResult) {
      const resMeta = atomicWriteFile(path.join(runDir, 'result.json'), JSON.stringify(redactValue(finalResult), null, 2) + '\n')
      finalResult.artifacts = [...artifacts, this._record(runDir, resMeta, 'application/json', 'result')]
    }

    return {
      runDir,
      stdoutRef: `artifacts/${outMeta.sha256}`,
      stderrRef: `artifacts/${errMeta.sha256}`,
      stdoutBytes: outMeta.size,
      stderrBytes: errMeta.size,
      stdoutSha256: outMeta.sha256,
      stderrSha256: errMeta.sha256,
      artifacts: finalResult ? finalResult.artifacts : artifacts,
      result: finalResult,
    }
  }

  _record(runDir, meta, mime, label) {
    return {
      label,
      path: path.relative(this.engagementDir, meta.path).replace(/\\/g, '/'),
      sha256: meta.sha256,
      size: meta.size,
      mime,
      run_rel_path: path.relative(runDir, meta.path).replace(/\\/g, '/'),
    }
  }
}

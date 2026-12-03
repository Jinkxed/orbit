// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { openExternalUrl, openPrivacySettings, PRIVACY_FILES_URL } from '../../src/main/navigation'

describe('openExternal', () => {
  it('openExternal rejects non-http urls', async () => {
    const open = vi.fn().mockResolvedValue(undefined)
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@b.c', 'ftp://example.com', 'not a url', '', 42]) {
      await expect(openExternalUrl(url, open)).rejects.toThrow(/http/)
    }
    expect(open).not.toHaveBeenCalled()
  })

  it('opens http and https urls in the default browser', async () => {
    const open = vi.fn().mockResolvedValue(undefined)
    await openExternalUrl('https://example.com/thread?id=1', open)
    await openExternalUrl('http://localhost:3000/', open)
    expect(open.mock.calls).toEqual([['https://example.com/thread?id=1'], ['http://localhost:3000/']])
  })

  it('opens Files and Folders in System Settings, and only through its own call', async () => {
    const open = vi.fn().mockResolvedValue(undefined)
    await openPrivacySettings(open)
    expect(open.mock.calls).toEqual([['x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders']])
    // The renderer's own link opening still refuses System Settings URLs, this one included.
    for (const url of [PRIVACY_FILES_URL, 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']) {
      await expect(openExternalUrl(url, open)).rejects.toThrow(/http/)
    }
    expect(open).toHaveBeenCalledTimes(1)
  })
})

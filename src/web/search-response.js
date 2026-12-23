// An optional first source is followed by exactly one final page or error.
// A disconnect must never turn the first line into a completed search.
export async function readSearchResponse(response, showFirst) {
  if (response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/x-ndjson') {
    return response.json()
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let receivedFirst = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const at = receivedFirst ? -1 : buffer.indexOf('\n')
      if (at >= 0) {
        const { first } = JSON.parse(buffer.slice(0, at))
        if (!first || typeof first.sessionId !== 'string' || !Number.isInteger(first.eventSeq)
          || typeof first.eventTime !== 'string' || typeof first.snippet !== 'string'
          || Object.hasOwn(first, 'source')) throw new Error('Invalid first source')
        buffer = buffer.slice(at + 1)
        receivedFirst = true
        showFirst(first)
      }
      if (done) break
    }
    if (!receivedFirst || !buffer.endsWith('\n') || buffer.indexOf('\n') !== buffer.length - 1) {
      throw new Error('Incomplete search')
    }
    const page = JSON.parse(buffer)
    if (!page.error && !Array.isArray(page.items)) throw new Error('Missing search results')
    return page
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

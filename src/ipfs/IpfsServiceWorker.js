const IpfsServiceWorker = (ChosenExtend = class {}) => class IpfsServiceWorker extends ChosenExtend { // eslint-disable-line
  // answers webtorrent's web seed range requests (BEP 19) from an ipfs gateway: the url carries the files metadata, the file name picks the cid
  static webSeedRespondWith (event, request) {
    if (!request.url.includes('/webtorrent-web-seed/') || !request.url.includes('/files-metadata/')) return false
    // webtorrent (lib/webconn.js) always sends bytes=start-end
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range') || '')
    if (!range) return event.respondWith(new Response('Range bytes=start-end required', { status: 400 })) || true
    const [directoryRoot, filesMetadataUrl] = request.url.split('/files-metadata/')
    const [filesMetadataString, pathname = ''] = filesMetadataUrl.split('/webtorrent-web-seed/')
    let filesMetadata, fileName
    try {
      // we do this on every request, since the request.url can change
      filesMetadata = JSON.parse(decodeURIComponent(filesMetadataString))
      fileName = decodeURIComponent(pathname.replace(/^.*\/(.*)$/, '$1'))
    } catch (error) {
      return event.respondWith(new Response('Files metadata required', { status: 400 })) || true
    }
    const file = IpfsServiceWorker.resolveFile(filesMetadata, fileName)
    if (!file) return event.respondWith(new Response(`FileName: ${fileName} not found in files metadata`, { status: 400 })) || true
    const start = Number(range[1])
    // open end (bytes=start-) reads to the file end; bytes=0-0 is one byte, not an open end
    const end = range[2] === '' ? file.length - 1 : Math.min(Number(range[2]), file.length - 1)
    if (start > end) return event.respondWith(new Response('Range not satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${file.length}` } })) || true
    // event.request.signal: webconn's abort (60 s timeout, torrent destroyed) also stops the gateway request
    return event.respondWith(IpfsServiceWorker.fetchRange(`${directoryRoot}/${file.cid}`, start, end, file.length, event.request.signal)) || true
  }

  // the file by name (multi file torrent) or the only one. The metadata comes from the magnet's fileList.json (anyone can write it), so only a plain cid goes into the gateway url (no ../ or ?)
  static resolveFile (files, fileName) {
    if (!Array.isArray(files)) return null
    const file = files.length === 1 ? files[0] : files.find(file => file?.name === fileName)
    if (!file || typeof file.cid !== 'string' || !/^[a-zA-Z0-9]+$/.test(file.cid) || !Number.isInteger(file.length) || file.length < 1) return null
    return file
  }

  // one gateway request per web seed request, its body piped through: backpressure and abort come with the stream, nothing is buffered here
  static async fetchRange (url, start, end, length, signal) {
    try {
      const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal })
      // a 200 is the whole file: as answer to one block it is wrong data and downloads the whole file for every block
      if (response.status !== 206) {
        response.body?.cancel().catch(() => {})
        return new Response(`Bad gateway response: ${response.status}`, { status: 502 })
      }
      return new Response(response.body, {
        status: 206,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${length}`,
          'Content-Length': String(end - start + 1)
        }
      })
    } catch (error) {
      return new Response(`Gateway error: ${error}`, { status: 502 })
    }
  }
}
// Start the worker
// const IpfsServiceWorker = new (IpfsServiceWorker())() // eslint-disable-line

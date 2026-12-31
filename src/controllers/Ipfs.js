// @ts-check
import '../ipfs/index.min.js'
import '../ipfs/blockstore-core@7.0.1/dist/index.min.js'
import '../ipfs/ipfs-unixfs-importer@17.0.1/dist/index.min.js'

/* global Environment */
/* global KuboRpcClient */
/* global IpfsUnixfsImporter */
/* global BlockstoreCore */
/* global HTMLElement */
/* global self */

/**
 * @typedef {{
 *  origin: string,
 *  originated?: 'seed'|'web-seed'|'cat',
 *  supports: ('add'|'cat'|'web-seed'|'fetch')[],
 *  hasError?: boolean,
 *  hasAddError?: boolean,
 *  client?: any
 * }} GATEWAY
 */

/**
 * @typedef {{
 *  cid: string,
 *  name: string | 'torrent',
 *  type: string | 'application/x-bittorrent',
 *  size?: number,
 *  offset?: number,
 *  length?: number}
 * } FILE_METADATA
 */

/**
 * https://github.com/ipfs/js-kubo-rpc-client/tree/main
 *
 * @export
 * @return {CustomElementConstructor | *}
 */
export default class Ipfs extends HTMLElement {
  constructor () {
    super()

    // set attribute namespace
    this.namespace = this.getAttribute('namespace') || 'ipfs-'
    this.generalRequestTimeout = 1000000
    // cat/fetch: a gateway without an answer by then gets skipped for the next one (generalRequestTimeout is for the uploads)
    this.firstByteTimeout = this.hasAttribute('first-byte-timeout') ? Number(this.getAttribute('first-byte-timeout')) : 15000
    /** @type {GATEWAY[]} */
    this.gateways = this.hasAttribute('preset-gateways')
      ? [
          {
            origin: 'https://ipfs.peerweb.site',
            supports: ['add', 'cat']
          },
          {
            origin: 'https://dcn-web.peerweb.site',
            supports: ['fetch', 'web-seed']
          },
          {
            origin: 'https://ipfs.oversas.org',
            supports: ['add', 'cat', 'web-seed', 'fetch']
          },
          {
            origin: 'https://ipfs.io',
            supports: ['web-seed', 'fetch']
          },
          {
            origin: 'https://ipfs.filebase.io',
            supports: ['web-seed', 'fetch']
          },
          {
            origin: 'https://ipfs.network.thegraph.com',
            supports: ['add', 'cat', 'fetch']
          },
          {
            origin: 'https://cdn.ipfsscan.io',
            supports: ['web-seed', 'fetch']
          },
          {
            origin: 'https://ipfs.decentralized-content.com',
            supports: ['web-seed', 'fetch']
          },
          {
            origin: 'https://dweb.link',
            supports: ['web-seed', 'fetch']
          },
          {
            origin: 'https://dget.top',
            supports: ['fetch']
          },
          {
            origin: 'https://gw.ipfs-lens.dev',
            supports: ['web-seed', 'fetch']
          },
          {
            origin: 'https://api.thegraph.com',
            supports: ['add', 'cat', 'fetch']
          },
          {
            origin: 'https://gateway.pinata.cloud',
            supports: ['web-seed', 'fetch']
          },
          {
            origin: 'https://ipfs.effect.ai',
            supports: ['add', 'web-seed', 'fetch']
          },
          {
            origin: 'https://ipfs.questbook.app',
            supports: ['add', 'cat']
          },
          {
            origin: 'https://gw-seattle.crustcloud.io:443',
            supports: ['add', 'cat']
          }
        ]
      : []
    if (this.getAttribute('preset-gateways') && typeof this.getAttribute('preset-gateways') === 'string') {
      try {
        // @ts-ignore
        this.gateways = JSON.parse(this.getAttribute('preset-gateways'))
      } catch (error) {
        console.warn('passed preset-gateways are not valid json')
      }
    }
    // @ts-ignore
    if (Environment?.ipfsGateways) this.gateways = Environment.ipfsGateways.concat(this.gateways)
    // can be async aka. lazy, is faster than the next request but even if not, it is not crucial, since this only loads if a gateway every hadError or hadAddError
    const gatewayOrigins = []
    this.loadGateways().then(result => {
      this.gateways = this.gateways.filter(gateway => {
        if (gatewayOrigins.includes(gateway.origin)) return false
        gatewayOrigins.push(gateway.origin)
        return true
      }).map(gateway => {
        let loadedGateway
        if (Array.isArray(result.value) && (loadedGateway = result.value.find(loadedGateway => gateway.origin === loadedGateway.origin))) {
          return Object.assign(loadedGateway, gateway)
        }
        return gateway
      })
      if (Array.isArray(result.value)) result.value.forEach(gateway => {
        if (gateway.origin && !gatewayOrigins.includes(gateway.origin)) {
          // peer gateways saved before the check: same rules as setGateways
          if (gateway.originated === 'web-seed' || gateway.originated === 'cat') {
            if (!Ipfs.isPublicHttpsGateway(gateway.origin)) return
            gatewayOrigins.push(gateway.origin)
            gateway.supports = (gateway.supports || []).filter(usage => usage !== 'add')
            return this.gateways.push(gateway)
          }
          gatewayOrigins.push(gateway.origin)
          this.gateways.unshift(gateway)
        }
      })
    })
    this.cidVersion = 0
    this.rawLeaves = false
    this.clientRpcVersion = `/api/v${this.cidVersion}`
    this.catProgressMap = new Map()
    this.fetchProgressMap = new Map()
    this.addProgressMap = new Map()

    // torrent.addWebSeed from filesCidMetadata
    // dispatched from controllers/Webtorrent.js when webtorrentAddEventListener => torrent.on 'infoHash'
    this.torrentAddWebSeed = async event => {
      if (event.detail.gateways) this.setGateways(event.detail.gateways, 'web-seed')
      const filterFileMetadata = fileListText => {
        try {
          const fileMetadata = typeof fileListText === 'string' ? JSON.parse(fileListText) : fileListText
          // we avoid sending the torrent file metadata with the addWebSeed link
          return fileMetadata.filter(fileMetadata => fileMetadata.type !== 'application/x-bittorrent')
        } catch (error) {
          console.warn('IPFS addWebSeed filesCidMetadata error!', error)
          return null
        }
      }
      const addWebSeedFunc = (torrent, filesCidMetadata) => {
        // https://www.bittorrent.org/beps/bep_0019.html calls a single file .../webtorrent-web-seed/ and multiple .../webtorrent-web-seed/file1/file2
        // so we pass some torrent file data through the addWebSeed url to the service worker
        this.gateways.forEach(gateway => {
          if (!gateway.hasError && gateway.supports.includes('web-seed') && !torrent.destroyed) torrent.addWebSeed(`${gateway.origin}/ipfs/files-metadata/${encodeURIComponent(JSON.stringify(filesCidMetadata))}/webtorrent-web-seed/`)
        })
      }
      // cat/fetch the filesMetadata from IPFS
      const fileListText = await this.catCidToText(event.detail.cid, true)
      let filesCidMetadata
      if (fileListText && (filesCidMetadata = filterFileMetadata(fileListText))) {
        addWebSeedFunc(event.detail.torrent, filesCidMetadata)
      } else {
        // wait for torrent to be ready, that we can read all files data to create the fileMetadata from scratch
        const doOnMetadata = async () => {
          const filesCidMetadata = await this.createFileListCidMetadata(event.detail.torrent.files, event.detail.torrent)
          addWebSeedFunc(event.detail.torrent, filterFileMetadata(filesCidMetadata))
          // add the filesCidMetadata to IPFS
          this.add(Ipfs.createFileListJsonFile(filesCidMetadata), event.detail.torrent)
        }
        if (event.detail.torrent.metadata) return doOnMetadata()
        return event.detail.torrent.on('metadata', doOnMetadata)
      }
    }

    // client.cat
    this.ipfsCatEventListener = async event => {
      const fileListText = await this.catCidToText(event.detail.cid, true)
      let fileList = []
      try {
        if (fileListText) fileList = JSON.parse(fileListText)
      } catch (error) {}
      this.respond(event.detail.resolve, event.detail?.dispatch, event.detail?.name || `${this.namespace}catted`, { files: await Promise.all(fileList.filter(entry => entry.type !== 'application/x-bittorrent').map(entry => this.catCidToFile(entry.cid, entry.name, entry.type))) })
    }

    // client.addAll
    this.ipfsSeedEventListener = event => {
      if (event.detail.gateways) this.setGateways(event.detail.gateways, 'seed')
      const addAllFunc = async (inputFiles, torrent) => {
        let cidOne
        // returns the filesCidMetadata cid
        if (event.detail?.resolveCid) this.respond(event.detail.resolveCid, event.detail?.dispatchCid, event.detail?.name || `${this.namespace}cid-seeded`, { cid: (cidOne = await this.createFileListCid(inputFiles, torrent)) })
        if (event.detail?.noUpload) return this.respond(event.detail.resolve, event.detail?.dispatch, event.detail?.name || `${this.namespace}cid-seeded`, { cid: cidOne })
        const { error, cid: cidTwo } = await this.addAll(inputFiles, torrent)
        // adds and returns the filesCidMetadata cid
        const status = error ? 'error' : 'done'
        torrent.ipfsStatus = status
        this.respond(event.detail?.resolve, event.detail?.dispatch, event.detail?.name || `${this.namespace}seeded`, { cid: cidTwo, torrent: event.detail.torrent, error, status })
        if (cidOne && cidTwo && cidOne !== cidTwo) console.warn('Error while creating cids', { cidOne, cidTwo })
        if (event.detail.cid && cidTwo && event.detail.cid !== cidTwo) console.warn('Error while creating cids', { eventDetailCid: event.detail.cid, cidTwo })
      }
      // preferred to consume the files directly from File Input but must be sorted analog controller/Webtorrent.js client.seed L: 282, sometimes the torrent.files made trouble to stream, which resulted in some Readable Stream error
      const files = event.detail.input ? Array.from(event.detail.input).sort((a, b) => a.name.localeCompare(b.name)) : event.detail.torrent.files
      // wait for torrent to be ready, that we can read offset and length
      if (event.detail.torrent.ready) return addAllFunc(files, event.detail.torrent)
      event.detail.torrent.on('ready', () => addAllFunc(files, event.detail.torrent))
    }

    this.ipfsGetTorrentFileEventListener = async event => {
      if (event.detail.gateways) this.setGateways(event.detail.gateways, 'cat')
      this.respond(event.detail?.resolve, event.detail?.dispatch, event.detail?.name || `${this.namespace}torrent-file`, { cid: event.detail.cid, torrentFile: await this.getTorrentFile(event.detail.cid) })
    }

    this.onlineEventListener = event => {
      this.gateways.forEach(gateway => {
        gateway.hasError = false
        gateway.hasAddError = false
      })
      this.saveGateways()
      this.catProgressMap.clear()
      this.fetchProgressMap.clear()
      this.addProgressMap.clear()
    }
  }

  connectedCallback () {
    this.globalEventTarget.addEventListener(`${this.namespace}add-web-seed`, this.torrentAddWebSeed)
    this.globalEventTarget.addEventListener(`${this.namespace}cat`, this.ipfsCatEventListener)
    this.globalEventTarget.addEventListener(`${this.namespace}seed`, this.ipfsSeedEventListener)
    this.globalEventTarget.addEventListener(`${this.namespace}get-torrent-file`, this.ipfsGetTorrentFileEventListener)
    self.addEventListener('online', this.onlineEventListener)
  }

  disconnectedCallback () {
    this.globalEventTarget.removeEventListener(`${this.namespace}add-web-seed`, this.torrentAddWebSeed)
    this.globalEventTarget.removeEventListener(`${this.namespace}cat`, this.ipfsCatEventListener)
    this.globalEventTarget.removeEventListener(`${this.namespace}seed`, this.ipfsSeedEventListener)
    this.globalEventTarget.removeEventListener(`${this.namespace}get-torrent-file`, this.ipfsGetTorrentFileEventListener)
    self.removeEventListener('online', this.onlineEventListener)
  }

  /**
   * @async
   * @param {(any)=>void} resolve
   * @param {boolean} dispatch
   * @param {string|undefined} name
   * @param {any} detail
   * @param {() => void} [callback = () => {}]
   * @return {Promise<void>}
   */
  respond (resolve, dispatch, name, detail, callback = () => {}) {
    const respond = async () => {
      callback()
      if (typeof resolve === 'function') {
        if (dispatch) {
          resolve(detail)
        } else {
          return resolve(detail)
        }
      }
      if (typeof name === 'string') {
        this.dispatchEvent(new CustomEvent(name, {
          detail: await detail,
          bubbles: true,
          cancelable: true,
          composed: true
        }))
        return detail
      }
      return false
    }
    return respond()
  }

  /**
   * Bundles all the files cid's, torrent.files metadata and torrentFile itself into one JSON called filesCidMetadata and returns it's cid
   *
   * @param {FileList} inputFiles
   * @param {any} torrent
   * @returns {Promise<{cid: string, error?: Error}>} // returns the filesCidMetadata cid
   */
  async addAll (inputFiles, torrent) {
    const filesCidMetadata = []
    // upload files and collect metadata
    await Promise.all(Ipfs.createFileListArray(inputFiles, torrent).map(async (file, i) => {
      filesCidMetadata.push(Ipfs.createFileMetadata(inputFiles, torrent, await this.add(file, torrent).result, i))
    }))
    let foundErrorData
    if ((foundErrorData = filesCidMetadata.find(data => data.error))) {
      if (torrent) torrent.ipfsStatus = 'error'
      this.dispatchEvent(new CustomEvent(`${this.namespace}error-${torrent.infoHash}`, {
        detail: {
          status: 'error',
          torrent,
          bytesUploaded: 0
        },
        bubbles: true,
        cancelable: true,
        composed: true
      }))
      if (filesCidMetadata.some(data => !data.cid || data.cid === 'error')) return { cid: 'error', error: foundErrorData.error }
    }
    let fileListJsonFile
    const { cid, error } = await this.add(fileListJsonFile = Ipfs.createFileListJsonFile(filesCidMetadata), torrent).result
    if (error) {
      if (torrent) torrent.ipfsStatus = 'error'
      this.dispatchEvent(new CustomEvent(`${this.namespace}error-${torrent.infoHash}`, {
        detail: {
          status: 'error',
          file: fileListJsonFile,
          torrent,
          bytesUploaded: 0
        },
        bubbles: true,
        cancelable: true,
        composed: true
      }))
      if (!cid || cid === 'error') return { cid: 'error', error }
    }
    return { cid: cid.toString(), error }
  }

  /**
   * Recomputes the cid of the received bytes with the same settings as the upload (cidVersion, rawLeaves) and compares
   * a cid made with other settings (other client, cid v1) does not match and gets dropped, safe side
   *
   * @param {string} cid
   * @param {Blob} blob
   * @returns {Promise<boolean>}
   */
  async isCidOf (cid, blob) {
    if (!cid || typeof cid !== 'string' || !blob) return false
    // hash only, keep no blocks: the bytes are in memory already
    const blockstore = {
      put: async key => key,
      has: async () => false,
      get: async () => { throw new Error('blockstore sink') }
    }
    try {
      // @ts-ignore
      for await (const result of IpfsUnixfsImporter.importer([{
        path: 'verify',
        // the importer takes no Blob/File (InvalidContentError), a stream like createFileListCid
        content: blob.stream()
      }], blockstore, {
        cidVersion: this.cidVersion,
        rawLeaves: this.rawLeaves,
        wrapWithDirectory: false
      })) {
        // importer emits directory entries too sometimes
        if (!result.path) continue
        if (result.cid.toString() === cid) return true
        console.warn('IPFS cid mismatch, dropped what the gateway sent', { cid, got: result.cid.toString() })
        return false
      }
    } catch (error) {
      console.warn('IPFS cid check failed', error)
    }
    return false
  }

  /**
   * Creates cid for fileList
   *
   * @param {FileList} inputFiles
   * @param {any} torrent
   * @returns {Promise<string>}
   */
  async createFileListCid (inputFiles, torrent) {
    // @ts-ignore
    const blockstore = new BlockstoreCore.MemoryBlockstore()
    let fileListCid = null
    // @ts-ignore
    for await (const result of IpfsUnixfsImporter.importer([{
      path: 'fileList.json',
      content: Ipfs.createFileListJsonFile(await this.createFileListCidMetadata(inputFiles, torrent)).stream()
    }], blockstore, {
      cidVersion: this.cidVersion,
      rawLeaves: this.rawLeaves,
      wrapWithDirectory: false
    })) {
      if (result.path === 'fileList.json') fileListCid = result.cid.toString()
    }
    return fileListCid
  }

  /**
   * Creates cid for fileList
   *
   * @param {FileList} inputFiles
   * @param {any} torrent
   * @returns {Promise<{cid: string, name: string | 'torrent', type: string | 'application/x-bittorrent', size?: number, offset?: number, length?: number}[]>}
   */
  async createFileListCidMetadata (inputFiles, torrent) {
    // @ts-ignore
    const blockstore = new BlockstoreCore.MemoryBlockstore()
    const filesCidMetadata = []
    await Promise.all(Ipfs.createFileListArray(inputFiles, torrent).map(async (file, i) => {
      // @ts-ignore
      for await (const result of IpfsUnixfsImporter.importer([
        file instanceof File
          ? {
              path: file.name,
              content: file
            }
          : file
      ], blockstore, {
        cidVersion: this.cidVersion,
        rawLeaves: this.rawLeaves,
        wrapWithDirectory: false
      })) {
        // importer emits directory entries too sometimes
        if (!result.path) continue
        filesCidMetadata.push(Ipfs.createFileMetadata(inputFiles, torrent, result, i))
      }
    }))
    return filesCidMetadata
  }

  /**
   * Instead of a folder, we create a list of all files plus torrent and put it into an array
   *
   * @param {FileList} inputFiles
   * @param {any} torrent
   * @returns {{path: string, content: ReadableStream}[]}
   */
  static createFileListArray (inputFiles, torrent) {
    return Array.from(inputFiles).concat([new File(
      [torrent.torrentFile],
      'torrent',
      {
        type: 'application/x-bittorrent'
      }
    )]).map(file => {
      return {
        path: file.name,
        get content () {
          return file.stream()
        }
      }
    }) // passing file.stream() does not work, for that reason we wait for torrent on done and not torrent on stream to pass the files for seeding
  }

  /**
   * Instead of a folder, we create a list of all files plus torrent and put it into an array
   *
   * @param {FileList} inputFiles
   * @param {any} torrent
   * @param {{cid: string, error?: Error}} result
   * @param {number} counter
   * @returns {{cid: string | 'error', name: string | 'torrent', type: string | 'application/x-bittorrent', size?: number, offset?: number, length?: number, error?: Error}}
   */
  static createFileMetadata (inputFiles, torrent, result, counter) {
    return result.error
      ? {
          cid: 'error',
          error: result.error,
          name: inputFiles[counter]?.name || 'torrent',
          type: inputFiles[counter]?.type || 'application/x-bittorrent',
          offset: torrent.files[counter]?.offset,
          length: torrent.files[counter]?.length
        }
      : inputFiles[counter]
        ? {
            cid: result.cid.toString(),
            // lastModified: inputFiles[counter].lastModified, // avoid this, otherwise the cid is always going to change
            name: inputFiles[counter].name,
            type: inputFiles[counter].type,
            offset: torrent.files[counter]?.offset,
            length: torrent.files[counter]?.length
          }
        : {
            cid: result.cid.toString(),
            name: 'torrent',
            type: 'application/x-bittorrent'
          }
  }

  static createFileListJsonFile (data) {
    return new File(
      [JSON.stringify(data.sort((a, b) => a.cid.localeCompare(b.cid)))],
      'fileList.json',
      { type: 'application/json' }
    )
  }

  /**
   * first get fileList.json then find torrent cid, download the torrent file and return
   *
   * @param {string} cid
   * @returns {Promise<File | null>}
   */
  async getTorrentFile (cid) {
    const fileListText = await this.catCidToText(cid, true)
    if (!fileListText) return null
    let json
    try {
      json = JSON.parse(fileListText)
    } catch (error) {
      return null
    }
    const torrentFileEntry = json.find(entry => entry.type === 'application/x-bittorrent')
    return torrentFileEntry?.cid ? this.catCidToFile(torrentFileEntry.cid, torrentFileEntry.name, torrentFileEntry.type) : null
  }

  /**
   * client.cat file from ipfs to text
   *
   * @param {string} cid
   * @param {boolean} [isJson=false]
   * @returns {Promise<string|null>}
   */
  catCidToText (cid, isJson = false) {
    const decodeText = chunks => {
      const decoder = new TextDecoder()
      return chunks.reduce((text, chunk) => (text += decoder.decode(chunk, { stream: true })), '') + decoder.decode()
    }
    return new Promise(resolve => {
      let counter = 0
      let didResolve = false
      const doResolve = response => {
        counter++
        if (!didResolve) {
          if (response) {
            resolve(response)
            didResolve = true
          } else if (counter >= 2) { // two which race, when none resulted in any useful response, resolve with null
            resolve(response)
            didResolve = true
          }
        }
      }
      const { result: catChunksPromise, getAbortController: catGetAbortController } = this.cat(cid)
      const { result: fetchResponsePromise, getAbortController: fetchGetAbortController } = this.fetch(cid)
      catChunksPromise.then(async ({ chunks, gateway, isAbortError }) => {
        const doResolveNull = () => {
          if (!isAbortError && gateway) {
            this.setGatewayError(gateway, 'hasError', true)
          }
          return doResolve(null)
        }
        if (!chunks) return doResolveNull()
        // a gateway can answer anything, only bytes which hash to the cid count
        if (!(await this.isCidOf(cid, new Blob(chunks)))) return doResolveNull()
        const text = decodeText(chunks)
        if (isJson) {
          try {
            JSON.parse(text)
          } catch (error) {
            return doResolveNull()
          }
        }
        fetchGetAbortController().abort()
        doResolve(text)
      })
      fetchResponsePromise.then(async ({ response, gateway, isAbortError }) => {
        const doResolveNull = () => {
          if (!isAbortError && gateway) {
            this.setGatewayError(gateway, 'hasError', true)
          }
          return doResolve(null)
        }
        if (!response?.ok) return doResolveNull()
        // the body read throws when cat won meanwhile and aborted this fetch
        const blob = await response.clone().blob().catch(() => null)
        if (blob === null) return doResolve(null)
        // a gateway can answer anything, only bytes which hash to the cid count
        if (!(await this.isCidOf(cid, blob))) return doResolveNull()
        const text = await blob.text()
        if (isJson) {
          try {
            JSON.parse(text)
          } catch (error) {
            return doResolveNull()
          }
        }
        catGetAbortController().abort()
        doResolve(text)
      })
    })
  }

  /**
   * client.cat file from ipfs to file
   *
   * @param {string} cid
   * @param {string} name
   * @param {string} type
   * @returns {Promise<File | null>}
   */
  async catCidToFile (cid, name, type) {
    const getFile = (chunks, name, type) => new File(
      // @ts-ignore
      chunks,
      name,
      {
        type
      }
    )
    return new Promise(resolve => {
      let counter = 0
      let didResolve = false
      const doResolve = response => {
        counter++
        if (!didResolve) {
          if (response) {
            resolve(response)
            didResolve = true
          } else if (counter >= 2) { // two which race, when none resulted in any useful response, resolve with null
            resolve(response)
            didResolve = true
          }
        }
      }
      const { result: catChunksPromise, getAbortController: catGetAbortController } = this.cat(cid)
      const { result: fetchResponsePromise, getAbortController: fetchGetAbortController } = this.fetch(cid)
      catChunksPromise.then(async ({ chunks, gateway, isAbortError }) => {
        const doResolveNull = () => {
          if (!isAbortError && gateway) {
            this.setGatewayError(gateway, 'hasError', true)
          }
          return doResolve(null)
        }
        if (!chunks) return doResolveNull()
        const file = getFile(chunks, name, type)
        // a gateway can answer anything, only bytes which hash to the cid count
        if (!(await this.isCidOf(cid, file))) return doResolveNull()
        fetchGetAbortController().abort()
        doResolve(file)
      })
      fetchResponsePromise.then(async ({ response, gateway, isAbortError }) => {
        const doResolveNull = () => {
          if (!isAbortError && gateway) {
            this.setGatewayError(gateway, 'hasError', true)
          }
          return doResolve(null)
        }
        if (!response?.ok) return doResolveNull()
        // the body read throws when cat won meanwhile and aborted this fetch
        const blob = await response.clone().blob().catch(() => null)
        if (!blob) return doResolve(null)
        // a gateway can answer anything, only bytes which hash to the cid count, the other race keeps running until then
        if (!(await this.isCidOf(cid, blob))) return doResolveNull()
        catGetAbortController().abort()
        doResolve(getFile([blob], name, type))
      })
    })
  }

  /**
   * Check if already catting else forward to _cat
   *
   * @param {string} cid
   * @returns {{result: Promise<{chunks: any[]|null, gateway:GATEWAY|null, isAbortError?:boolean}>, getAbortController: () => AbortController}}
   */
  cat (cid) {
    if (this.catProgressMap.has(cid)) return this.catProgressMap.get(cid)
    const catResult = this._cat(cid)
    this.catProgressMap.set(cid, catResult)
    catResult.result.finally(result => this.catProgressMap.delete(cid))
    return catResult
  }

  /**
   * cat resp. download through ipfs client
   *
   * @param {string} cid
   * @param {GATEWAY[]} tried
   * @returns {{result: Promise<{chunks: any[]|null, gateway:GATEWAY|null, isAbortError?:boolean}>, getAbortController: () => AbortController}}
   */
  _cat (cid, tried = []) {
    const abortController = new AbortController()
    // the retry's controller: getAbortController must reach the gateway asked last, not only the first retry
    let getAbortController = () => abortController
    const func = async () => {
      const gatewayResult = this.getGateway('cat', false, tried)
      if (gatewayResult.gateway?.client) {
        const client = gatewayResult.gateway.client
        let timedOut = false
        // no first chunk within firstByteTimeout: ask the next gateway (a slow body after that is fine)
        const timeoutId = setTimeout(() => {
          timedOut = true
          abortController.abort()
        }, this.firstByteTimeout)
        try {
          const chunks = []
          for await (const chunk of client.cat(cid, { signal: abortController.signal })) {
            clearTimeout(timeoutId)
            chunks.push(chunk)
          }
          clearTimeout(timeoutId)
          this.setGatewayError(gatewayResult.gateway, 'hasError', false)
          return { chunks, gateway: gatewayResult.gateway }
        } catch (error) {
          clearTimeout(timeoutId)
          if (error.name === 'AbortError' && !timedOut) {
            return { chunks: null, gateway: gatewayResult.gateway, isAbortError: true }
          } else if (error.name === 'HTTPError') {
            // the gateway answered with a status (block not found, 404/500 for this cid): not there (yet), no gateway error, ask the next one
            const catResult = this._cat(cid, [...tried, gatewayResult.gateway])
            getAbortController = catResult.getAbortController
            return catResult.result
          } else {
            this.setGatewayError(gatewayResult.gateway, 'hasError', true)
            if (!gatewayResult.ignoreError) {
              const catResult = this._cat(cid, tried)
              getAbortController = catResult.getAbortController
              return catResult.result
            } else {
              return { chunks: null, gateway: gatewayResult.gateway }
            }
          }
        }
      } else {
        console.warn('No more viable gateways...', this.gateways)
        return { chunks: null, gateway: null }
      }
    }
    return { result: this.resolveWhenOnline(func), getAbortController: () => getAbortController() }
  }

  /**
   * Check if already fetching else forward to _fetch
   *
   * @param {string} cid
   * @returns {{result: Promise<{response: Response|null, gateway:GATEWAY|null, isAbortError?:boolean}>, getAbortController: () => AbortController}}
   */
  fetch (cid) {
    if (this.fetchProgressMap.has(cid)) return this.fetchProgressMap.get(cid)
    const fetchResult = this._fetch(cid)
    this.fetchProgressMap.set(cid, fetchResult)
    fetchResult.result.finally(result => this.fetchProgressMap.delete(cid))
    return fetchResult
  }

  /**
   * fetch resp. download through ipfs client
   *
   * @param {string} cid
   * @param {GATEWAY[]} tried
   * @returns {{result: Promise<{response: Response|null, gateway:GATEWAY|null, isAbortError?:boolean}>, getAbortController: () => AbortController}}
   */
  _fetch (cid, tried = []) {
    const abortController = new AbortController()
    // the retry's controller: getAbortController must reach the gateway asked last, not only the first retry
    let getAbortController = () => abortController
    const func = () => {
      const gatewayResult = this.getGateway('fetch', false, tried)
      if (gatewayResult.gateway) {
        let timedOut = false
        // no response within firstByteTimeout: ask the next gateway (the body may take longer, the timer stops at the headers)
        const timeoutId = setTimeout(() => {
          timedOut = true
          abortController.abort()
        }, this.firstByteTimeout)
        return fetch(`${gatewayResult.gateway.origin}/ipfs/${cid}`, { signal: abortController.signal }).then(response => {
          clearTimeout(timeoutId)
          this.setGatewayError(gatewayResult.gateway, 'hasError', false)
          // not there (yet) on this gateway (404, 5xx): no gateway error, ask the next one
          if (!response.ok) {
            response.body?.cancel().catch(() => {})
            // @ts-ignore
            const fetchResult = this._fetch(cid, [...tried, gatewayResult.gateway])
            getAbortController = fetchResult.getAbortController
            return fetchResult.result
          }
          return { response, gateway: gatewayResult.gateway }
          // @ts-ignore
        }).catch(error => {
          clearTimeout(timeoutId)
          if (error.name === 'AbortError' && !timedOut) {
            return { response: null, gateway: gatewayResult.gateway, isAbortError: true }
          } else {
            this.setGatewayError(gatewayResult.gateway, 'hasError', true)
            if (!gatewayResult.ignoreError) {
              const fetchResult = this._fetch(cid, tried)
              getAbortController = fetchResult.getAbortController
              return fetchResult.result
            } else {
              return { response: null, gateway: gatewayResult.gateway }
            }
          }
        })
      } else {
        console.warn('No more viable gateways...', this.gateways)
        return Promise.resolve({ response: null, gateway: null })
      }
    }
    return { result: this.resolveWhenOnline(func), getAbortController: () => getAbortController() }
  }

  /**
   * Check if already adding else forward to _add
   *
   * @method
   * @name add
   * @kind method
   * @memberof Ipfs
   * @param {{path: string, content: ReadableStream}|File} file
   * @param {any} torrent
   * @returns {{result: Promise<{cid: string, error?: Error}>, getAbortController: () => AbortController}}
   */
  add (file, torrent) {
    // @ts-ignore
    const key = `${torrent.infoHash}-${file.name || file.path || torrent.name || 'none'}`
    if (this.addProgressMap.has(key)) return this.addProgressMap.get(key)
    const addResult = this._add(file, torrent)
    this.addProgressMap.set(key, addResult)
    // cleanup only: the caller handles a rejection of addResult.result, this branch must not become an unhandled one
    addResult.result.finally(result => this.addProgressMap.delete(key)).catch(() => {})
    return addResult
  }

  /**
   * Add to IPFS
   *
   * @method
   * @name add
   * @kind method
   * @memberof Ipfs
   * @param {{path: string, content: ReadableStream}|File} file
   * @param {any} torrent
   * @returns {{result: Promise<{cid: string, error?: Error}>, getAbortController: () => AbortController}}
   */
  _add (file, torrent) {
    let abortController = new AbortController()
    const func = async () => {
      const createFileCid = async file => {
        // create the cid local when .add fails to at least get the file list json file
        // @ts-ignore
        const blockstore = new BlockstoreCore.MemoryBlockstore()
        // @ts-ignore
        for await (const result of IpfsUnixfsImporter.importer([
          file instanceof File
            ? {
                path: file.name,
                // the importer takes no Blob/File (InvalidContentError), a stream like createFileListCid
                content: file.stream()
              }
            : file
        ], blockstore, {
          cidVersion: this.cidVersion,
          rawLeaves: this.rawLeaves,
          wrapWithDirectory: false
        })) {
          // importer emits directory entries too sometimes
          if (!result.path) continue
          return result
        }
      }
      const gatewayResult = this.getGateway('add')
      if (gatewayResult.gateway?.client) {
        const client = gatewayResult.gateway.client
        try {
          if (torrent) {
            torrent.ipfsStatus = 'progress'
            this.dispatchEvent(new CustomEvent(`${this.namespace}progress-${torrent.infoHash}`, {
              detail: {
                status: 'progress',
                file,
                torrent,
                bytesUploaded: 0,
                gateway: gatewayResult.gateway
              },
              bubbles: true,
              cancelable: true,
              composed: true
            }))
          }
          const result = await client.add(file, {
            pin: true,
            cidVersion: this.cidVersion,
            rawLeaves: this.rawLeaves,
            wrapWithDirectory: false,
            timeout: this.generalRequestTimeout,
            progress: torrent
              ? (...args) => {
                  torrent.ipfsStatus = 'progress'
                  this.dispatchEvent(new CustomEvent(`${this.namespace}progress-${torrent.infoHash}`, {
                    detail: {
                      status: torrent.ipfsStatus,
                      file,
                      torrent,
                      bytesUploaded: args[0],
                      path: args[1],
                      gateway: gatewayResult.gateway
                    },
                    bubbles: true,
                    cancelable: true,
                    composed: true
                  }))
                }
              : null
          })
          if (torrent) {
            torrent.ipfsStatus = 'done'
            this.dispatchEvent(new CustomEvent(`${this.namespace}done-${torrent.infoHash}`, {
              detail: {
                status: torrent.ipfsStatus,
                file,
                torrent,
                gateway: gatewayResult.gateway
              },
              bubbles: true,
              cancelable: true,
              composed: true
            }))
          }
          this.setGatewayError(gatewayResult.gateway, 'hasAddError', false)
          return result
        } catch (error) {
          if (torrent) {
            torrent.ipfsStatus = 'error'
            this.dispatchEvent(new CustomEvent(`${this.namespace}error-${torrent.infoHash}`, {
              detail: {
                status: torrent.ipfsStatus,
                file,
                torrent,
                error,
                gateway: gatewayResult.gateway
              },
              bubbles: true,
              cancelable: true,
              composed: true
            }))
          }
          if (error.name === 'AbortError') {
            return { ...(await createFileCid(file)), error }
          } else {
            this.setGatewayError(gatewayResult.gateway, 'hasAddError', true)
            if (!gatewayResult.ignoreError) {
              const addResult = this._add(file, torrent)
              abortController = addResult.getAbortController()
              return addResult.result
            } else {
              console.warn('Failed to add...', error, file)
              return { ...(await createFileCid(file)), error }
            }
          }
        }
      } else {
        console.warn('No more viable gateways...', this.gateways)
        return { ...(await createFileCid(file)), error: new Error('No more viable gateways...') }
      }
    }
    return { result: this.resolveWhenOnline(func), getAbortController: () => abortController }
  }

  /**
   * set new gateways
   * 
   * @param {string[]} gateways
   * @param {'seed'|'web-seed'|'cat'} [originated='seed']
   * @param {("add" | "cat" | "web-seed" | "fetch")[]} [supports=['add', 'cat', 'web-seed', 'fetch']]
   * @returns {void}
   */
  setGateways (gateways, originated = 'seed', supports = ['add', 'cat', 'web-seed', 'fetch']) {
    const gatewaysLength = this.gateways.length
    // 'web-seed' and 'cat' come from a peer's magnet (tri), 'seed' from the own upload
    const fromPeer = originated !== 'seed'
    gateways.forEach(gatewayUrl => {
      const key = Ipfs.gatewayKey(gatewayUrl)
      if (!key) return
      // a peer must not point us at localhost or the LAN (Kubo RPC is POST, routers and NAS listen there)
      if (fromPeer && !Ipfs.isPublicHttpsGateway(gatewayUrl)) return
      // exact compare: gatewayUrl.includes(gateway.origin) took https://ipfs.io.evil.test (or any url containing a known origin) for ipfs.io
      if (this.gateways.some(gateway => Ipfs.gatewayKey(gateway.origin) === key)) return
      const gateway = {
        origin: key,
        // a peer's gateway never gets our uploads
        supports: fromPeer ? supports.filter(usage => usage !== 'add') : supports,
        originated
      }
      // a peer's gateway goes last, it must not take over before the presets
      if (fromPeer) {
        this.gateways.push(gateway)
      } else {
        this.gateways.unshift(gateway)
      }
    })
    if (gatewaysLength !== this.gateways.length) this.saveGateways()
  }

  /**
   * normalized gateway url for the compare: origin plus path, no trailing slash, or null if invalid
   *
   * @param {string} gatewayUrl
   * @returns {string | null}
   */
  static gatewayKey (gatewayUrl) {
    if (!gatewayUrl || typeof gatewayUrl !== 'string') return null
    try {
      const url = new URL(gatewayUrl)
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
      return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
    } catch (error) {
      return null
    }
  }

  /**
   * a gateway from a peer must be https on a public host name, no ip literal, no localhost, no local names
   *
   * @param {string} gatewayUrl
   * @returns {boolean}
   */
  static isPublicHttpsGateway (gatewayUrl) {
    let url
    try {
      url = new URL(gatewayUrl)
    } catch (error) {
      return false
    }
    if (url.protocol !== 'https:' || url.username || url.password) return false
    // URL normalizes 2130706433, 0x7f.1 etc. to 127.0.0.1 and lowercases
    const hostname = url.hostname.replace(/\.$/, '')
    // ip literals: v4 dotted or v6 in brackets, a public gateway uses a name with a certificate
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.startsWith('[')) return false
    if (!hostname.includes('.')) return false
    if (/(^|\.)(localhost|local|lan|home|internal|intranet|corp|home\.arpa)$/.test(hostname)) return false
    return true
  }

  /**
   * get the gateways by usage
   *
   * @param {'add'|'cat'|'web-seed'|'fetch'} usage
   * @param {boolean} [ignoreError=false]
   * @param {GATEWAY[]} [exclude=[]] already asked for this request
   * @returns {{gateway: GATEWAY | null, ignoreError: boolean}}
   */
  getGateway (usage, ignoreError = false, exclude = []) {
    const gatewaysFiltered = this.gateways.filter(gateway => (usage === 'add' ? !gateway.hasAddError : !gateway.hasError))
    const findGatewayFunc = gateway => {
      if (!gateway.supports.includes(usage) || exclude.some(excluded => excluded.origin === gateway.origin)) return false
      // KuboRpcClient is only used for add and cat
      if (!gateway.client && ['add', 'cat'].includes(usage)) {
        // @ts-ignore
        gateway.client = KuboRpcClient.create({
          url: `${gateway.origin}${this.clientRpcVersion}`,
          timeout: this.generalRequestTimeout
        })
      }
      return true
    }
    let gateway = gatewaysFiltered.find(findGatewayFunc)
    if (!gateway && ignoreError) {
      gateway = this.gateways.find(findGatewayFunc)
      clearTimeout(this.resetGatewaysTimeoutId)
      this.resetGatewaysTimeoutId = setTimeout(() => {
        this.gateways.forEach(gateway => {
          gateway.hasError = false
          gateway.hasAddError = false
        })
        this.saveGateways()
      }, 1000) // cool down 1 sec. before resetting
    }
    return gateway
      ? { gateway, ignoreError }
      : ignoreError
        ? { gateway: null, ignoreError }
        : this.getGateway(usage, true, exclude)
  }

  saveGateways () {
    this.dispatchEvent(new CustomEvent('storage-set', {
      detail: {
        key: `${this.namespace}gateways`,
        value: this.gateways.map(gateway => {
          if (gateway.client) delete gateway.client
          return gateway
        })
      },
      bubbles: true,
      cancelable: true,
      composed: true
    }))
  }

  loadGateways () {
    return new Promise(resolve => this.dispatchEvent(new CustomEvent('storage-get', {
      detail: {
        key: `${this.namespace}gateways`,
        resolve
      },
      bubbles: true,
      cancelable: true,
      composed: true
    })))
  }

  // TODO: distinguish error like "413 Request Entity Too Large". to decide if gateways error flag shall be set or how to handle, this is going to be covered by the upload dialog.
  setGatewayError (gateway, propName, flag) {
    // undefined counts as false, else every first success saves
    if (!!gateway[propName] === flag) return
    // a gateway that answers again is fine again (only setting true kept it banned, also across sessions through saveGateways)
    gateway[propName] = flag
    this.saveGateways()
  }

  /**
   * Executes a function as soon as only
   * TODO: NOTE: this triggered a freeze after returning to navigator.onLine when all fires from the queue and getGateway does reset too quick. trying now with: this.resetGatewaysTimeoutId
   *
   * @param {()=>any} func
   * @returns {Promise<any>}
   */
  resolveWhenOnline (func) {
    let resolveFunc = resolve => resolve
    const promise = new Promise(resolve => (resolveFunc = resolve))
    if (navigator.onLine) {
      resolveFunc(func())
    } else {
      self.addEventListener('online', () => resolveFunc(func()), { once: true })
    }
    return promise
  }

  get globalEventTarget () {
    // @ts-ignore
    return this._globalEventTarget || (this._globalEventTarget = self.Environment?.activeRoute || document.body)
  }
}

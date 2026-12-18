/*
 * 自动预装并启用「宽屏 / 屏幕适配」模组 (widescreen)。
 *
 * 原理：游戏网页版本地把已安装模组放在 IndexedDB(pvz-remake-mods/archives)，
 * 把每个档案的安装/启用状态放在 localStorage(pvz-remake:player-mods:<档案>:state)。
 * 本页面在游戏主程序启动前，把随站分发的 widescreen.zip 按游戏自己的算法写入这两处，
 * 于是游戏的原生模组流程会像"玩家已经手动装过"一样自动加载宽屏适配。
 *
 * 特性：
 *  - 幂等：仅首次注入；之后尊重玩家在 /mod 里的启用、禁用与卸载。
 *  - 多档案：给现有全部档案以及 none(新档案继承用) 都启用。
 *  - 容错：任何步骤失败都不阻塞游戏启动，只是退回原版画面。
 *
 * 想关闭自动加载：删除 index.html 里对 auto-widescreen.js 的引用即可。
 * 想重新触发：在控制台执行 localStorage.removeItem('pvz-remake:auto-widescreen') 后刷新。
 */
(function () {
    'use strict'

    var MOD_ID = 'widescreen'
    var ZIP_URL = 'widescreen.zip'
    var DONE_KEY = 'pvz-remake:auto-widescreen'
    var MODS_PREFIX = 'pvz-remake:player-mods:'
    var REGISTRY_KEY = 'pvz-remake:profiles:registry'
    var STARTING_KEY = 'pvz-remake:mods-starting'
    var PENDING_KEY = 'pvz-remake:pending-mod-changes'
    var DB_NAME = 'pvz-remake-mods'
    var STORE = 'archives'
    var HASH_CHUNK = 4 << 20

    // 游戏在下次主菜单清理的"启动中"标记。注入是干净启动，先清掉，避免游戏跳过模组。
    function clearBootFlags() {
        try {
            localStorage.removeItem(STARTING_KEY)
            localStorage.removeItem(PENDING_KEY)
        } catch (e) {}
    }

    // 复刻 ModManager.archiveKey，保证 key 与游戏原生算法一致。
    async function archiveKey(id, bytes) {
        var length = bytes.length
        var a = 0x811c9dc5
        var b = 0x9e3779b9 ^ length
        for (var start = 0; start < length; start += HASH_CHUNK) {
            var chunk = bytes.subarray(start, Math.min(start + HASH_CHUNK, length))
            for (var i = 0; i < chunk.length; i++) {
                a = Math.imul(a ^ chunk[i], 0x01000193)
                b = Math.imul(b ^ chunk[i], 0x5bd1e995)
                b ^= b >>> 15
            }
        }
        var hex = function (value) { return (value >>> 0).toString(16).padStart(8, '0') }
        return id + '@' + length.toString(36) + '-' + hex(a) + hex(b)
    }

    function openDatabase() {
        return new Promise(function (resolve, reject) {
            var request = indexedDB.open(DB_NAME, 1)
            request.onupgradeneeded = function () {
                var db = request.result
                if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
            }
            request.onsuccess = function () { resolve(request.result) }
            request.onerror = function () { reject(request.error) }
        })
    }

    function getArchive(db, key) {
        return new Promise(function (resolve, reject) {
            var request = db.transaction(STORE).objectStore(STORE).get(key)
            request.onsuccess = function () { resolve(request.result) }
            request.onerror = function () { reject(request.error) }
        })
    }

    function putArchive(db, key, blob) {
        return new Promise(function (resolve, reject) {
            var tx = db.transaction(STORE, 'readwrite')
            tx.objectStore(STORE).put(blob, key)
            tx.oncomplete = function () { resolve() }
            tx.onerror = tx.onabort = function () { reject(tx.error) }
        })
    }

    function selectionKey(profile) {
        return MODS_PREFIX + (profile == null ? 'none' : profile) + ':state'
    }

    // none + 已存在的全部档案，New档案会继承 none/当前档案，所以都写上最稳妥。
    function targetProfiles() {
        var ids = [null]
        try {
            var registry = JSON.parse(localStorage.getItem(REGISTRY_KEY) || 'null')
            if (registry && Array.isArray(registry.summaries)) {
                registry.summaries.forEach(function (summary) {
                    if (summary && typeof summary.id === 'number' && ids.indexOf(summary.id) < 0) ids.push(summary.id)
                })
            }
        } catch (e) {}
        return ids
    }

    function enableFor(profile, key) {
        var storageKey = selectionKey(profile)
        var raw = null
        try { raw = localStorage.getItem(storageKey) } catch (e) {}
        var selection = null
        try { selection = raw ? JSON.parse(raw) : null } catch (e) {}

        if (!selection || typeof selection !== 'object' || !selection.installed || typeof selection.installed !== 'object'
            || !Array.isArray(selection.enabled) || !Array.isArray(selection.order)) {
            selection = { installed: {}, enabled: [], order: [] }
        }
        var installed = {}
        Object.keys(selection.installed).forEach(function (id) {
            if (typeof selection.installed[id] === 'string') installed[id] = selection.installed[id]
        })
        var enabled = selection.enabled.filter(function (id) { return typeof id === 'string' })
        var order = selection.order.filter(function (id) { return typeof id === 'string' })
        if (installed[MOD_ID] === key && enabled.indexOf(MOD_ID) >= 0 && order.indexOf(MOD_ID) >= 0) return
        installed[MOD_ID] = key
        if (enabled.indexOf(MOD_ID) < 0) enabled.unshift(MOD_ID)
        if (order.indexOf(MOD_ID) < 0) order.unshift(MOD_ID)
        localStorage.setItem(storageKey, JSON.stringify({ installed: installed, enabled: enabled, order: order }))
    }

    async function run() {
        // 已完成过：不再改动玩家的选择，只清掉可能的崩溃标记后正常启动。
        if (localStorage.getItem(DONE_KEY) === '1') { clearBootFlags(); return }

        var response = await fetch(ZIP_URL)
        if (!response.ok) throw new Error('fetch ' + ZIP_URL + ' -> ' + response.status)
        var buffer = await response.arrayBuffer()
        var bytes = new Uint8Array(buffer)
        var key = await archiveKey(MOD_ID, bytes)

        var db = await openDatabase()
        try {
            if (!(await getArchive(db, key))) await putArchive(db, key, new Blob([buffer]))
        } finally {
            db.close()
        }

        targetProfiles().forEach(function (profile) { enableFor(profile, key) })
        localStorage.setItem(DONE_KEY, '1')
        clearBootFlags()
        console.info('[AutoWidescreen] 已自动安装并启用宽屏适配模组 ' + MOD_ID + ' (' + key + ')')
    }

    // 失败只告警，不阻塞游戏；把 Promise 挂到全局，index.html 会等它结束再启动游戏。
    var boot = run().catch(function (error) {
        console.warn('[AutoWidescreen] 自动加载宽屏模组失败，将以原版画面启动：', error)
    })
    window.__pvzAutoWidescreen = boot
})()

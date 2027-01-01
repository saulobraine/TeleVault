#!/usr/bin/env node
/// <reference lib="dom" />
'use strict';
Object.defineProperty(exports, "__esModule", { value: true });
// Visual parity harness: renders each app screen in Chromium with a fake
// window.api and captures a screenshot, so screens can be compared against the
// Stitch designs. Static analysis cannot see spacing or colour; this can.
//
// Usage: node scripts/visual-capture.js [--out DIR]
// Output: one PNG per screen plus a manifest.json describing what was captured.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const RENDERER = path.join(ROOT, 'renderer');
const outArgIdx = process.argv.indexOf('--out');
const OUT_DIR = outArgIdx > 0 ? path.resolve(process.argv[outArgIdx + 1]) : path.join(ROOT, '.visual');
/** Screens that exist and the nav entry that activates each. */
const SCREENS = [
    { id: 'screenLogin', nav: null, name: 'entrar-no-telegram', state: 'loggedOut' },
    { id: 'screenDrive', nav: 'unidade', name: 'unidade-montada' },
    { id: 'screenDrive', nav: 'unidade', name: 'desbloquear-cofre', vault: 'bloqueado' },
    { id: 'screenFiles', nav: 'arquivos', name: 'arquivos-no-drive' },
    { id: 'screenTransfers', nav: 'transferencias', name: 'transferencias' },
    { id: 'screenSync', nav: 'sync', name: 'sincronizar' },
    { id: 'screenOptions', nav: null, name: 'opcoes', viaProfile: true },
    { id: 'screenLog', nav: 'registro', name: 'registro' },
    { id: 'screenAudit', nav: 'auditoria', name: 'auditoria' },
];
/** A believable app state so screens render populated, not empty. */
function fakeState() {
    return {
        brand: { appName: 'TeleVault', tagline: 'Cofre criptografado no Telegram', channelTitle: 'TeleVault Storage', volumeLabel: 'TeleVault', appVersion: '1.3.1' },
        vault: { status: 'desbloqueado', configured: true, unlocked: true, remembered: true, canRemember: true, remoteLocked: false },
        status: 'montado',
        user: { id: 1, name: 'Guilherme', phone: '+55' },
        hasApi: true,
        apiId: '27483716',
        channel: { title: 'TeleVault Storage' },
        mounted: { letter: 'T', mode: 'rclone', mountPath: 'T:\\' },
        letter: 'T',
        cacheSizeGB: 10,
        transfersSimultaneas: 4,
        freeLetters: ['V', 'Z'],
        winfsp: true,
        rclone: true,
        stats: { files: 2457, dirs: 521, bytes: 45982734950 },
        telemetry: {
            dcId: 4, dcLabel: 'DC4 (Amsterdam)', pingMs: 18,
            indexItemsCount: 2457, maxFolderDepth: 6,
            cacheUsedBytes: 5_368_709_120, cacheMaxBytes: 10_737_418_240,
            transferSpeedBps: 44_878_234, pendingSyncCount: 0, queuedUploads: 0,
            categories: { fotos: 1248, videos: 192, audio: 340, docs: 512, binarios: 64, outros: 88 },
        },
        integrity: { ok: true, total: 2457, checkedAt: Date.now(), rootHash: 'a1b2c3d4e5f6' },
        activity: [],
        transferHistory: [],
        log: ['[INFO] Servidor local pronto', '[INFO] Unidade T: montada'],
        dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\televault\\dados',
        sync: { rodando: false, progresso: null, ultimo: Date.now(), marcadas: 4, auto: true, pastas: [], pastasCanais: false, faltantesSync: null },
        previas: { arquivos: 120, bytes: 34_000_000, limite: 10_737_418_240 },
        miniaturas: { ativo: true, rodando: false, feitos: 12, total: 40, atual: null, ligado: true },
        updateStatus: { state: 'idle', version: null, error: null },
        appVersion: '1.3.1',
    };
}
/**
 * The app shows the login screen when there is no session.
 * hasApi stays true because that is the real state for anyone who already
 * saved credentials — and only then does the app show the QR step, which is
 * the default mode the Stitch design documents.
 */
function loggedOutState() {
    const base = fakeState();
    return {
        ...base,
        vault: { ...base.vault, status: 'sem-cofre', configured: false, unlocked: false },
        status: 'desconectado',
        user: null,
        hasApi: true,
        apiId: '27483716',
        channel: null,
        mounted: null,
        stats: { files: 0, dirs: 0, bytes: 0 },
        telemetry: { ...base.telemetry, categories: {} },
    };
}
function driveSyncState(variant = 'default') {
    const state = fakeState();
    // Drive Sync is available only in native CFAPI mode; mirror that contract in visual fixtures.
    state.mountMode = 'cfapi';
    state.syncRootPath = 'C:\\Users\\demo\\AppData\\Roaming\\TeleVault';
    state.mounted = { letter: 'T', mode: 'cfapi', mountPath: state.syncRootPath };
    state.driveSyncVariant = variant;
    state.sync = {
        ...state.sync,
        pastas: [
            { path: '/Documentos', title: 'Documentos', chave: 'channel-docs-01', channelId: 'channel-docs-01', arquivos: 42, bytes: 181000000, off: false, apagado: false },
            { path: '/Fotos', title: 'Fotos', chave: 'channel-photos-02', channelId: 'channel-photos-02', arquivos: 128, bytes: 2400000000, off: variant === 'errors', apagado: false },
            { path: '/Backup', title: 'Backup', chave: 'channel-backup-03', channelId: 'channel-backup-03', arquivos: 8, bytes: 64000000, off: false, apagado: variant === 'blocked' },
        ],
    };
    return state;
}
/** Injects the fake bridge before any renderer script runs. */
function installFakeApi(state) {
    const files = {
        '/': [
            { name: 'ConservasBraine', path: '/ConservasBraine', type: 'dir', size: 0, mtime: null },
            { name: 'Cursos', path: '/Cursos', type: 'dir', size: 0, mtime: null },
            { name: 'Fotos', path: '/Fotos', type: 'dir', size: 0, mtime: null },
            { name: 'relatorio.pdf', path: '/relatorio.pdf', type: 'file', size: 2_411_724, mtime: Date.now() },
            { name: 'backup.zip', path: '/backup.zip', type: 'file', size: 188_743_680, mtime: Date.now() },
        ],
    };
    const base = {
        estado: async () => ({ ok: true, data: state }),
        opcoes: async () => ({
            ok: true,
            data: { autoMount: true, autoStart: false, miniaturas: true, cacheSizeGB: 10, transfersSimultaneas: 4, modoMontagem: 'rclone', syncRootPath: 'C:\\Users\\demo\\AppData\\Roaming\\Televault', tuning: {} },
        }),
        letras: async () => ({ ok: true, data: ['V', 'Z'] }),
        conversas: async () => ({ ok: true, data: [] }),
        listarArquivos: async (dir) => ({ ok: true, data: { path: dir || '/', entries: files[dir || '/'] || [] } }),
        auditoriaEventos: async () => ({
            ok: true,
            data: {
                events: [
                    { id: 'e1', timestamp: Date.now(), level: 'info', category: 'crypto', message: 'Bloco decifrado', verified: true },
                    { id: 'e2', timestamp: Date.now() - 60_000, level: 'warn', category: 'sync', message: 'Retry de upload', verified: true },
                ],
                metrics: { totalEventos: 8910, verificados: 8910, falhas: 0, warn: 2, sessionId: '0x4D2A9B8F' },
            },
        }),
        previewDriveSync: async (request) => {
            const blocked = state.driveSyncVariant === 'blocked';
            const items = blocked
                ? [
                    { path: 'Documentos/relatorio.pdf', type: 'file', status: 'conflict', reason: 'remote-newer', size: 12582912 },
                    { path: 'Documentos/notas.txt', type: 'file', status: 'skipped-unknown', reason: 'unknown-type', size: 4096 },
                    { path: 'Backup/arquivo.bin', type: 'file', status: 'vanished', reason: 'source-missing', size: 0 },
                ]
                : [
                    { path: 'Documentos', type: 'dir', status: 'upload-eligible', reason: 'local-new', size: 0 },
                    { path: 'Documentos/relatorio.pdf', type: 'file', status: 'upload-eligible', reason: 'local-new', size: 12582912 },
                    { path: 'Documentos/notas.txt', type: 'file', status: 'unchanged', reason: 'same-hash', size: 4096 },
                    { path: 'Fotos', type: 'dir', status: 'upload-eligible', reason: 'local-new', size: 0 },
                    { path: 'Fotos/viagem.jpg', type: 'file', status: 'upload-eligible', reason: 'local-new', size: 5242880 },
                    { path: 'Backup/conflito.zip', type: 'file', status: 'conflict', reason: 'remote-newer', size: 7340032 },
                ];
            const eligibleItems = blocked ? 0 : 42;
            return { ok: true, data: {
                    status: 'ready', planId: 'demo-plan', planRevision: 1, expiresAt: Date.now() + 120000,
                    direction: request.direction, scope: request.scope, hydrate: request.hydrate === true,
                    eligibleItems, eligibleBytes: blocked ? 0 : 181000000,
                    plan: { indexRevision: 7, items },
                } };
        },
        startDriveSyncJob: async () => ({ ok: true, data: { status: 'started', jobId: 'demo-drive-sync-job' } }),
        getDriveSyncJob: async () => {
            const failed = state.driveSyncVariant === 'errors';
            const items = failed
                ? [
                    { path: 'Documentos/relatorio.pdf', direction: 'local-to-cloud', planStatus: 'upload-eligible', state: 'failed', reason: 'network-timeout', attempts: 3, bytesDone: 0, bytesTotal: 12582912, error: 'Tempo limite excedido' },
                    { path: 'Documentos/notas.txt', direction: 'local-to-cloud', planStatus: 'upload-eligible', state: 'done', reason: 'uploaded', attempts: 1, bytesDone: 4096, bytesTotal: 4096 },
                ]
                : [
                    { path: 'Documentos/relatorio.pdf', direction: 'local-to-cloud', planStatus: 'upload-eligible', state: 'running', reason: 'uploading', attempts: 1, bytesDone: 7340032, bytesTotal: 12582912 },
                ];
            return { ok: true, data: {
                    jobId: 'demo-drive-sync-job', planId: 'demo-plan', planRevision: 1, direction: 'local-to-cloud',
                    scope: { kind: 'all' }, state: failed ? 'partial' : 'running', createdAt: Date.now() - 5000,
                    updatedAt: Date.now(), currentPath: 'Documentos/relatorio.pdf', totalItems: items.length,
                    finishedItems: failed ? 2 : 0, bytesDone: failed ? 4096 : 7340032,
                    bytesTotal: failed ? 12587008 : 12582912, stalePaths: [], items,
                } };
        },
        cancelDriveSyncJob: async () => ({ ok: true, data: {
                jobId: 'demo-drive-sync-job', planId: 'demo-plan', planRevision: 1, direction: 'local-to-cloud',
                scope: { kind: 'all' }, state: 'cancelled', createdAt: Date.now() - 5000, updatedAt: Date.now(),
                currentPath: null, totalItems: 1, finishedItems: 0, bytesDone: 0, bytesTotal: 12582912,
                stalePaths: [], items: [],
            } }),
        nvmeCacheClear: async () => ({ ok: true, data: { evictedCount: 12, freedBytes: 34000000 } }),
        limparPrevias: async () => ({ ok: true, data: { evictedCount: 12, freedBytes: 34000000 } }),
        checkForUpdates: async () => ({ ok: true, data: { state: 'idle', version: null, error: null } }),
        aoMudarEstado: () => { },
        aoErro: () => { },
        aoIntegridade: () => { },
        aoAvisoPerfilAntigo: () => { },
        aoAbrirArquivoNoTeleVault: () => { },
        rendererStartupReady: () => { },
    };
    // Anything the views call that we did not stub resolves to an empty success,
    // so a missing stub cannot crash a screen. Handlers ao* registram callback e
    // por contrato devolvem undefined (sincrono), nao Promise.
    window.api = base;
    window.api = new Proxy(window.api, {
        get(target, prop) {
            if (typeof prop === 'string' && prop in target)
                return target[prop];
            if (typeof prop === 'string' && /^ao[A-Z]/.test(prop))
                return () => { };
            return async () => ({ ok: true, data: null });
        },
    });
}
async function main() {
    const { chromium } = require('playwright');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), '[]');
    const browser = await chromium.launch({
        ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
            ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
            : {}),
    });
    // Local prototype references are rendered at 1280px; capture the app at the
    // same CSS viewport so geometry and typography are compared at 1:1 scale.
    const width = Number(process.env.CAPTURE_WIDTH) || 1280;
    const height = Number(process.env.CAPTURE_HEIGHT) || 1024;
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const browserErrors = [];
    let activeScreen = 'startup';
    page.on('console', (message) => { if (message.type() === 'error')
        browserErrors.push({ screen: activeScreen, source: 'console', message: message.text() }); });
    page.on('pageerror', (error) => browserErrors.push({ screen: activeScreen, source: 'pageerror', message: error.message }));
    const manifest = [];
    for (const screen of SCREENS) {
        activeScreen = screen.name;
        const errorStart = browserErrors.length;
        // Fresh load per screen so state does not leak between captures.
        await page.goto('about:blank');
        let st = screen.state === 'loggedOut' ? loggedOutState() : fakeState();
        // A screen can require a specific vault state; the unlock card only exists
        // when the vault is locked, otherwise the screen is legitimately empty.
        if (screen.vault)
            st = { ...st, vault: { ...st.vault, status: screen.vault } };
        await page.addInitScript(installFakeApi, st);
        await page.goto('file://' + path.join(RENDERER, 'index.html').replace(/\\/g, '/'));
        await page.waitForFunction(() => Boolean(window.TeleVaultUI));
        // The namespace is created by the first module, before app.js finishes
        // booting. Wait until the initial IPC state has been rendered before
        // clicking navigation controls, otherwise the click can be lost.
        await page.waitForFunction(() => Array.from(document.querySelectorAll('.screen')).some((el) => !el.classList.contains('hidden')), undefined, { timeout: 15000 });
        if (screen.viaProfile) {
            await page.evaluate(() => {
                document.querySelector('[data-profile-trigger]')?.click();
                document.querySelector('[data-profile-action="options"]')?.click();
            });
            await page.waitForTimeout(600);
        }
        else if (screen.nav) {
            await page.evaluate((nav) => {
                const btn = document.querySelector(`.nav[data-tela="${nav}"]`);
                if (btn)
                    btn.click();
            }, screen.nav);
            // Let the view's async load settle before capturing.
            await page.waitForTimeout(600);
        }
        const visible = await page.evaluate((id) => {
            const el = document.getElementById(id);
            return Boolean(el && !el.classList.contains('hidden'));
        }, screen.id);
        const file = path.join(OUT_DIR, `${screen.name}.png`);
        await page.screenshot({ path: file, fullPage: true });
        // Geometry of the blocks a comparison cares about, measured from the DOM.
        const geometry = await page.evaluate((id) => {
            const root = document.getElementById(id);
            if (!root)
                return null;
            const box = (sel) => {
                const el = root.querySelector(sel);
                if (!el)
                    return null;
                const r = el.getBoundingClientRect();
                return { x: Math.round(r.x), y: Math.round(r.y + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
            };
            return { hero: box('#driveHero, .drive-card, #cardLoginFlow, .card'), kpi: box('.grid-layout'), screen: box('#' + id), sidebar: (() => {
                    const sb = document.querySelector('.sidebar');
                    if (!sb)
                        return null;
                    const r = sb.getBoundingClientRect();
                    return { x: Math.round(r.x), y: Math.round(r.y + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
                })() };
        }, screen.id);
        manifest.push({ screen: screen.id, name: screen.name, visible, file: path.basename(file), geometry, errors: browserErrors.slice(errorStart) });
        console.log(`${visible ? 'OK  ' : 'HIDE'} ${screen.name}`);
    }
    const captureSpecial = async (name, state, action, visibleSelector) => {
        activeScreen = name;
        const errorStart = browserErrors.length;
        await page.goto('about:blank');
        await page.addInitScript(installFakeApi, state);
        await page.goto('file://' + path.join(RENDERER, 'index.html').replace(/\\/g, '/'));
        await page.waitForTimeout(650);
        await page.locator('.nav[data-tela="arquivos"]').click();
        await page.waitForTimeout(650);
        await action(page);
        const visible = await page.locator(visibleSelector).evaluate((element) => {
            if (element instanceof HTMLDialogElement)
                return element.open;
            return !element.classList.contains('hidden');
        }).catch(() => false);
        const file = path.join(OUT_DIR, `${name}.png`);
        if (/^drive-sync-dialog-[abc]$/.test(name)) {
            await page.locator('#drive-sync-dialog').screenshot({ path: file });
        }
        else {
            await page.screenshot({ path: file, fullPage: true });
        }
        if (name === 'drive-sync-selective-tree' || name === 'drive-sync-blocked-empty-states') {
            await page.locator('#drive-sync-dialog').screenshot({ path: path.join(OUT_DIR, `${name}-dialog.png`) });
        }
        if (name === 'drive-sync-pane-errors-pause') {
            await page.locator('.files-sidebar').screenshot({ path: path.join(OUT_DIR, `${name}-pane.png`) });
        }
        const geometry = await page.evaluate(() => {
            const root = document.getElementById('screenFiles');
            const r = root?.getBoundingClientRect();
            const dialog = document.getElementById('drive-sync-dialog');
            const d = dialog?.getBoundingClientRect();
            return {
                screen: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
                dialog: d && dialog?.open ? { x: Math.round(d.x), y: Math.round(d.y), w: Math.round(d.width), h: Math.round(d.height) } : null,
                pane: (() => { const pane = document.querySelector('.files-sidebar'); if (!pane)
                    return null; const p = pane.getBoundingClientRect(); return { x: Math.round(p.x), y: Math.round(p.y + window.scrollY), w: Math.round(p.width), h: Math.round(p.height) }; })(),
            };
        });
        manifest.push({ screen: 'screenFiles', name, visible, file: path.basename(file), geometry, errors: browserErrors.slice(errorStart) });
        console.log(`${visible ? 'OK  ' : 'HIDE'} ${name}`);
    };
    await captureSpecial('drive-sync-navigation-f1', driveSyncState(), async (specialPage) => {
        await specialPage.locator('#queueSearch, #file-search').first().focus().catch(() => { });
        await specialPage.keyboard.press('F1').catch(() => { });
    }, '#screenFiles');
    await captureSpecial('drive-sync-dialog-a', driveSyncState(), async (specialPage) => {
        await specialPage.locator('#btn-open-drive-sync-all').click();
    }, '#drive-sync-dialog');
    await captureSpecial('drive-sync-dialog', driveSyncState(), async (specialPage) => {
        await specialPage.locator('#btn-open-drive-sync-all').click();
        await specialPage.locator('#btn-preview-drive-sync').click();
        await specialPage.waitForTimeout(250);
    }, '#drive-sync-dialog');
    await captureSpecial('drive-sync-dialog-b', driveSyncState(), async (specialPage) => {
        await specialPage.locator('#btn-open-drive-sync-all').click();
        await specialPage.locator('#btn-preview-drive-sync').click();
        await specialPage.waitForTimeout(250);
    }, '#drive-sync-dialog');
    await captureSpecial('drive-sync-selective-tree', driveSyncState(), async (specialPage) => {
        await specialPage.locator('#btn-open-drive-sync-all').click();
        await specialPage.locator('#btn-preview-drive-sync').click();
        await specialPage.waitForTimeout(250);
        await specialPage.locator('#drive-sync-preview details summary').click();
    }, '#drive-sync-dialog');
    await captureSpecial('drive-sync-dialog-c', driveSyncState(), async (specialPage) => {
        await specialPage.locator('#btn-open-drive-sync-all').click();
        await specialPage.locator('#btn-preview-drive-sync').click();
        await specialPage.waitForTimeout(250);
        await specialPage.locator('#btn-start-drive-sync').click();
        await specialPage.waitForTimeout(250);
    }, '#drive-sync-dialog');
    await captureSpecial('drive-sync-pane-errors-pause', driveSyncState('errors'), async (specialPage) => {
        await specialPage.locator('#btn-open-drive-sync-all').click();
        await specialPage.locator('#btn-preview-drive-sync').click();
        await specialPage.waitForTimeout(250);
        await specialPage.locator('#btn-start-drive-sync').click();
        await specialPage.waitForTimeout(1100);
        await specialPage.locator('#btn-close-drive-sync').click().catch(() => { });
    }, '#screenFiles');
    await captureSpecial('drive-sync-blocked-empty-states', driveSyncState('blocked'), async (specialPage) => {
        await specialPage.locator('#btn-open-drive-sync-all').click();
        await specialPage.locator('#btn-preview-drive-sync').click();
        await specialPage.waitForTimeout(250);
    }, '#drive-sync-dialog');
    await browser.close();
    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const hidden = manifest.filter((m) => !m.visible);
    const withErrors = manifest.filter((m) => Array.isArray(m.errors) && m.errors.length > 0);
    console.log(`\n${manifest.length} telas capturadas em ${OUT_DIR}`);
    if (hidden.length || withErrors.length) {
        console.log(`AVISO: ${hidden.length} tela(s) não ficaram visíveis: ${hidden.map((h) => h.name).join(', ')}`);
        process.exitCode = 1;
    }
}
if (require.main === module) {
    main().catch((err) => {
        console.error('Falha na captura visual:', err instanceof Error ? err.message : String(err));
        process.exit(2);
    });
}
module.exports = { installFakeApi };

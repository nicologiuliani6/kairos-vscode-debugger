import {
    LoggingDebugSession,
    InitializedEvent,
    InvalidatedEvent,
    StoppedEvent,
    TerminatedEvent,
    StackFrame,
    Scope,
    Source,
    Thread,
    OutputEvent
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import * as koffi from 'koffi';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import { Worker } from 'worker_threads';

/* ======================================================================
 *  IMPORTANTE: stdout è il canale DAP — NON scriverci mai direttamente.
 *  Tutto l'output (log, VM output) va su file o come DAP OutputEvent.
 * ====================================================================== */

const logFile = '/tmp/kairos-dap.log';

/** Se true, logga ogni chunk pipe (lento: sync I/O → riempie la pipe da sola). */
const LOG_PIPE_CHUNKS = process.env.KAIROS_DAP_LOG_PIPE === '1';

function log(msg: string) {
    fs.appendFileSync(logFile, new Date().toISOString() + ' ' + msg + '\n');
}

log('DAP adapter avviato');

/* ======================================================================
 *  Caricamento libvm_dap.so tramite koffi
 * ====================================================================== */

let LIB_PATH = '/usr/local/lib/kairos/dap.so';

let lib: any;
let vm_debug_new:                   ()                                    => any;
let vm_debug_free:                  (dbg: any)                            => void;
let vm_debug_start:                 (bytecode: string, dbg: any)          => void;
let vm_debug_stop:                  (dbg: any)                            => void;
let vm_debug_step:                  (dbg: any)                            => number;
let vm_debug_step_back:             (dbg: any)                            => number;
let vm_debug_continue:              (dbg: any)                            => number;
let vm_debug_continue_inverse:      (dbg: any)                            => number;
let vm_debug_set_breakpoint:        (dbg: any, line: number)              => void;
let vm_debug_clear_breakpoint:      (dbg: any, line: number)              => void;
let vm_debug_ignore_breakpoint_once:(dbg: any, line: number)              => void;
let vm_debug_clear_all_breakpoints: (dbg: any)                            => void;
let vm_debug_vars_json_ext:         (dbg: any, out: Buffer, sz: number)   => number;
let vm_debug_dump_json_ext:         (dbg: any, out: Buffer, sz: number)   => number;
let vm_debug_get_output_fd:         (dbg: any)                            => number;
let vm_debug_output_ext:            (dbg: any, out: Buffer, sz: number)   => number;
let vm_debug_error_ext:             (dbg: any, out: Buffer, sz: number)   => number;
/* Thread e undo causale (un thread per ramo di par, id da 1 = main) */
let vm_debug_step_thread:           (dbg: any, tid: number)               => number;
let vm_debug_step_back_thread:      (dbg: any, tid: number)               => number;
let vm_debug_undo_causal_line:      (dbg: any, tid: number, line: number) => number;
let vm_debug_find_action:           (dbg: any, tid: number, line: number) => number;
let vm_debug_find_action_thread:    (dbg: any, tid: number, line: number) => number;
let vm_debug_causal_preview_json_ext:(dbg: any, tid: number, idx: number, out: Buffer, sz: number) => number;
let vm_debug_threads_json_ext:      (dbg: any, out: Buffer, sz: number)   => number;
let vm_debug_vars_json_thread_ext:  (dbg: any, tid: number, out: Buffer, sz: number) => number;
let vm_debug_focus_thread:          (dbg: any)                            => number;
let vm_debug_report_ext:            (dbg: any, out: Buffer, sz: number)   => number;

function loadLib() {
    log('Carico libvm_dap.so da: ' + LIB_PATH);
    try {
        lib = koffi.load(LIB_PATH);
        log('libvm_dap.so caricata OK');
    } catch (e: any) {
        log('ERRORE koffi.load: ' + e.message);
        throw e;
    }
    try {
        vm_debug_new                   = lib.func('void* vm_debug_new()');
        vm_debug_free                  = lib.func('void  vm_debug_free(void*)');
        vm_debug_start                 = lib.func('void  vm_debug_start(str, void*)');
        vm_debug_stop                  = lib.func('void  vm_debug_stop(void*)');
        vm_debug_step                  = lib.func('int   vm_debug_step(void*)');
        vm_debug_step_back             = lib.func('int   vm_debug_step_back(void*)');
        vm_debug_continue              = lib.func('int   vm_debug_continue(void*)');
        vm_debug_continue_inverse      = lib.func('int   vm_debug_continue_inverse(void*)');
        vm_debug_set_breakpoint        = lib.func('void  vm_debug_set_breakpoint(void*, int)');
        vm_debug_clear_breakpoint      = lib.func('void  vm_debug_clear_breakpoint(void*, int)');
        vm_debug_ignore_breakpoint_once= lib.func('void  vm_debug_ignore_breakpoint_once(void*, int)');
        vm_debug_clear_all_breakpoints = lib.func('void  vm_debug_clear_all_breakpoints(void*)');
        vm_debug_vars_json_ext         = lib.func('int   vm_debug_vars_json_ext(void*, void*, int)');
        vm_debug_dump_json_ext         = lib.func('int   vm_debug_dump_json_ext(void*, void*, int)');
        vm_debug_get_output_fd         = lib.func('int   vm_debug_get_output_fd(void*)');
        vm_debug_output_ext            = lib.func('int   vm_debug_output_ext(void*, void*, int)');
        vm_debug_error_ext             = lib.func('int   vm_debug_error_ext(void*, void*, int)');
        vm_debug_step_thread           = lib.func('int   vm_debug_step_thread(void*, int)');
        vm_debug_step_back_thread      = lib.func('int   vm_debug_step_back_thread(void*, int)');
        vm_debug_undo_causal_line      = lib.func('int   vm_debug_undo_causal_line(void*, int, int)');
        vm_debug_find_action           = lib.func('int   vm_debug_find_action(void*, int, int)');
        vm_debug_find_action_thread    = lib.func('int   vm_debug_find_action_thread(void*, int, int)');
        vm_debug_causal_preview_json_ext = lib.func('int vm_debug_causal_preview_json_ext(void*, int, int, void*, int)');
        vm_debug_threads_json_ext      = lib.func('int   vm_debug_threads_json_ext(void*, void*, int)');
        vm_debug_vars_json_thread_ext  = lib.func('int   vm_debug_vars_json_thread_ext(void*, int, void*, int)');
        vm_debug_focus_thread          = lib.func('int   vm_debug_focus_thread(void*)');
        vm_debug_report_ext            = lib.func('int   vm_debug_report_ext(void*, void*, int)');
        log('Funzioni caricate OK');
    } catch (e: any) {
        log('ERRORE func binding: ' + e.message);
        throw e;
    }
}

/* ======================================================================
 *  Compilazione .kairos → bytecode
 * ====================================================================== */

function compileBytecode(
    kairosFile: string,
    kairosApp:  string,
): { bytecode: string; compileOutput: string } {

    const appDir = path.dirname(kairosApp);

    log(`compileBytecode: app=${kairosApp}, file=${kairosFile}`);

    const result = spawnSync(
        kairosApp,
        [kairosFile, '--dap'],
        { cwd: appDir, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }
    );

    const stdoutText = result.stdout || '';
    const begin = '<<<KAIROS_BYTECODE_BEGIN>>>';
    const end = '<<<KAIROS_BYTECODE_END>>>';
    const m = stdoutText.match(new RegExp(`${begin}\\n([\\s\\S]*?)\\n${end}`));
    if (!m) {
        const fallback = [stdoutText, result.stderr || ''].filter(Boolean).join('\n').trim();
        throw new Error(`Compilazione fallita (bytecode non ricevuto da stdout):\n${fallback}`);
    }
    const bytecode = m[1].endsWith('\n') ? m[1] : `${m[1]}\n`;
    const stdoutWithoutBytecode = stdoutText.replace(m[0], '').trim();

    const compileOutput = [stdoutWithoutBytecode, result.stderr || '']
        .filter(Boolean)
        .join('\n')
        .trim();
    return { bytecode, compileOutput };
}

/* ======================================================================
 *  vm_debug_continue in un Worker thread separato
 * ====================================================================== */

function runContinueInWorker(dbgPtr: bigint): Promise<number> {
    return new Promise((resolve, reject) => {
        const workerCode = `
const { workerData, parentPort } = require('worker_threads');
const koffi = require(workerData.koffiPath);

try {
    const lib = koffi.load(workerData.libPath);
    const vm_debug_continue = lib.func('int vm_debug_continue(void*)');
    const line = vm_debug_continue(workerData.dbgPtr);
    parentPort.postMessage({ ok: true, line });
} catch (e) {
    parentPort.postMessage({ ok: false, error: e.message });
}
        `;

        const worker = new Worker(workerCode, {
            eval: true,
            workerData: {
                libPath:   LIB_PATH,
                dbgPtr,
                koffiPath: require.resolve('koffi'),
            }
        });

        worker.on('message', (msg) => {
            if (msg.ok) resolve(msg.line);
            else        reject(new Error(msg.error));
        });
        worker.on('error', reject);
    });
}

/* ======================================================================
 *  Lettura dalla pipe C → Debug Console
 * ====================================================================== */

class PipeReader {
    private fd:       number;
    private socket:   net.Socket | null      = null;
    private interval: NodeJS.Timeout | null  = null;
    private onData:   (text: string) => void;
    private usedFallback = false;

    constructor(fd: number, onData: (text: string) => void) {
        this.fd     = fd;
        this.onData = onData;
    }

    start() {
        log(`PipeReader.start fd=${this.fd}`);
        try {
            const sock = new net.Socket({
                fd:            this.fd,
                readable:      true,
                writable:      false,
                allowHalfOpen: true,
            });
            sock.setEncoding('utf-8');

            let socketOk = false;

            sock.on('data', (chunk: string) => {
                socketOk = true;
                if (LOG_PIPE_CHUNKS) {
                    log(`pipe[socket] data: ${JSON.stringify(chunk)}`);
                }
                this.onData(chunk);
            });

            sock.on('error', (err) => {
                log(`pipe[socket] errore: ${err.message} — passo al polling`);
                sock.destroy();
                this.socket = null;
                if (!socketOk) this._startPolling();
            });

            sock.on('end',   () => log('pipe[socket] EOF'));
            sock.on('close', () => log('pipe[socket] chiusa'));

            sock.resume();
            this.socket = sock;

        } catch (e: any) {
            log(`PipeReader socket fallito: ${e.message} — uso polling`);
            this._startPolling();
        }
    }

    private _startPolling() {
        if (this.usedFallback) return;
        this.usedFallback = true;
        log(`PipeReader: avvio polling fd=${this.fd}`);

        let inFlight = false;
        this.interval = setInterval(() => {
            if (inFlight) return;
            inFlight = true;
            const buf = Buffer.alloc(65536);
            fs.read(this.fd, buf, 0, buf.length, null, (err, bytesRead, b) => {
                inFlight = false;
                if (err) {
                    log(`pipe[poll] read err: ${err.message}`);
                    return;
                }
                if (bytesRead > 0) {
                    const text = b.toString('utf-8', 0, bytesRead);
                    if (LOG_PIPE_CHUNKS) {
                        log(`pipe[poll] data: ${JSON.stringify(text)}`);
                    }
                    this.onData(text);
                }
            });
        }, 16);
    }

    stop() {
        if (this.socket)   { this.socket.destroy(); this.socket = null; }
        if (this.interval) { clearInterval(this.interval); this.interval = null; }
    }
}

/* ======================================================================
 *  Interfaccia LaunchArgs
 * ====================================================================== */

interface LaunchArgs extends DebugProtocol.LaunchRequestArguments {
    program:      string;
    stopOnEntry?: boolean;
    kairosApp?:    string;
    kairosLib?:    string;
}

/* ======================================================================
 *  Sessione DAP principale
 * ====================================================================== */

class KairosDebugSession extends LoggingDebugSession {

    private dbg:        any    = null;
    private dbgPtr:     bigint = 0n;
    private sourceFile: string = '';
    private pipeReader: PipeReader | null = null;
    private launchReady = false;
    private configurationDone = false;
    private autoContinuePending = false;
    private breakpoints = new Set<number>();
    private terminationTimer: NodeJS.Timeout | null = null;
    private pipeHasEmittedOutput: boolean = false;

    constructor() {
        super();
        // loadLib() viene chiamato in launchRequest dopo aver impostato LIB_PATH
        this.setDebuggerLinesStartAt1(true);
        this.setDebuggerColumnsStartAt1(true);
    }

    /* ── Initialize ── */
    protected initializeRequest(
        response: DebugProtocol.InitializeResponse,
        _args:    DebugProtocol.InitializeRequestArguments
    ) {
        response.body = response.body || {};
        response.body.supportsStepBack                 = true;
        response.body.supportsConfigurationDoneRequest = true;
        this.sendResponse(response);
        this.sendEvent(new InitializedEvent());
    }

    /* ── Helper output ── */
    private sendOutput(text: string, cat: string = 'console') {
        this.sendEvent(new OutputEvent(text, cat));
    }

    /* ── Pipe output dalla VM ── */
    private startOutputPipe() {
        if (!this.dbg) return;
        const fd = vm_debug_get_output_fd(this.dbg);
        log(`startOutputPipe: fd=${fd}`);
        if (fd < 0) return;

        this.pipeReader = new PipeReader(fd, (text) => {
            this.pipeHasEmittedOutput = true;
            // 'console' e' visualizzato in modo piu' affidabile in Debug Console.
            this.sendOutput(text, 'console');
        });
        this.pipeReader.start();
    }

    private stopOutputPipe() {
        if (this.pipeReader) { this.pipeReader.stop(); this.pipeReader = null; }
    }

    private clearTerminationTimer() {
        if (this.terminationTimer) {
            clearTimeout(this.terminationTimer);
            this.terminationTimer = null;
        }
    }

    private emitStopped(reason: string) {
        // Evita duplicati: in DAP_MODE la VM può esporre lo stesso output sia via pipe
        // che via out_buf. Preferiamo SEMPRE la pipe; out_buf viene usato solo come
        // fallback a fine esecuzione se la pipe non ha consegnato nulla.
        // Si ferma tutto il programma: il thread mostrato e' quello in focus
        // (chi ha fatto il passo o ha incontrato il breakpoint).
        let tid = 1;
        try { tid = this.dbg ? (vm_debug_focus_thread(this.dbg) || 1) : 1; } catch { tid = 1; }
        const ev = new StoppedEvent(reason, tid) as DebugProtocol.StoppedEvent;
        ev.body.allThreadsStopped = true;
        this.sendEvent(ev);
    }

    /* Errore (passo rifiutato, ...) e resoconto (che cosa e' stato disfatto,
       thread che aspetta il partner) dell'ultimo comando, in Debug Console. */
    private reportLastCommand() {
        if (!this.dbg) return;
        const buf = Buffer.alloc(8192);
        let n = vm_debug_error_ext(this.dbg, buf, buf.length);
        if (n > 0) this.sendOutput(buf.toString('utf-8', 0, Math.min(n, buf.length - 1)) + '\n', 'console');
        const rb = Buffer.alloc(8192);
        n = vm_debug_report_ext(this.dbg, rb, rb.length);
        if (n > 0) this.sendOutput(rb.toString('utf-8', 0, n) + '\n', 'console');
    }

    private invalidateState() {
        this.sendEvent(new InvalidatedEvent(['variables', 'registers']));
        this.sendEvent(new InvalidatedEvent(['stacks', 'threads'] as any));
    }

    // Flush sincrono del buffer VM (fallback anti-race a fine esecuzione).
    private flushVmOutputBuffer(): number {
        if (!this.dbg) return 0;
        const buf = Buffer.alloc(1024 * 1024);
        let emitted = 0;
        for (;;) {
            let n = 0;
            try {
                n = vm_debug_output_ext(this.dbg, buf, buf.length);
            } catch {
                break;
            }
            if (n <= 0) break;
            this.sendOutput(buf.toString('utf-8', 0, n), 'console');
            emitted += n;
        }
        if (emitted > 0) this.pipeHasEmittedOutput = true;
        return emitted;
    }

    // Fallback: se il dump VM non e' arrivato, costruiscilo dallo stato corrente.
    private emitFallbackFinalDump() {
        const vars = this.getVariables();
        if (!vars || vars.length === 0) return;
        const lines: string[] = ['=== VM dump ==='];
        for (const v of vars) {
            const value = Array.isArray(v.value) ? `[${v.value.join(', ')}]` : String(v.value);
            lines.push(`${v.name}: ${value}`);
        }
        this.sendOutput(`${lines.join('\n')}\n`, 'console');
    }

    // Drain best-effort direttamente dal fd pipe (utile dopo uno step o uno stepBack).
    private async flushPipeFdBestEffort(attempts: number = 6, delayMs: number = 40) {
        if (!this.dbg) return;
        const fd = vm_debug_get_output_fd(this.dbg);
        if (fd < 0) return;

        for (let i = 0; i < attempts; i++) {
            const text = await new Promise<string>((resolve) => {
                const buf = Buffer.alloc(65536);
                fs.read(fd, buf, 0, buf.length, null, (err, bytesRead, b) => {
                    if (err || bytesRead <= 0) return resolve('');
                    resolve(b.toString('utf-8', 0, bytesRead));
                });
            });
            if (text) {
                log(`pipe[flush] data: ${JSON.stringify(text)}`);
                this.pipeHasEmittedOutput = true;
                this.sendOutput(text, 'console');
            }
            await new Promise((r) => setTimeout(r, delayMs));
        }
    }

    /* ── Launch ── */
    protected launchRequest(
        response: DebugProtocol.LaunchResponse,
        args:     LaunchArgs
    ) {
        // Imposta LIB_PATH prima di loadLib()
        if (args.kairosLib) {
            LIB_PATH = args.kairosLib;
        }

        log('launchRequest chiamato, program=' + args.program);
        log('kairosApp=' + (args.kairosApp || 'NON IMPOSTATO'));
        log('kairosLib=' + LIB_PATH);

        // Carica la libreria ora che LIB_PATH è aggiornato
        try {
            loadLib();
        } catch (e: any) {
            this.sendErrorResponse(response, 1, `Cannot load the debugger library (dap.so): ${e.message}`);
            return;
        }

        this.sourceFile = args.program;

        let bytecode:      string;
        let compileOutput: string;
        try {
            const appPath = args.kairosApp || '';
            if (!appPath) {
                this.sendErrorResponse(response, 1, 'kairosApp is not set in launch.json');
                return;
            }
            ({ bytecode, compileOutput } = compileBytecode(this.sourceFile, appPath));
        } catch (e: any) {
            this.sendOutput(`Errore di compilazione:\n${e.message}`, 'stderr');
            this.sendErrorResponse(response, 1, `Compilation failed: ${e.message}`);
            return;
        }

        if (compileOutput) {
            this.sendOutput(`[LEXER->PARSER->AST->BYTECODE]\n${compileOutput}\n`, 'console');
        }

        this.dbg = vm_debug_new();
        try {
            this.dbgPtr = BigInt(koffi.address(this.dbg));
        } catch {
            this.dbgPtr = BigInt(this.dbg);
        }

        this.pipeHasEmittedOutput = false;
        vm_debug_start(bytecode, this.dbg);
        this.startOutputPipe();
        this.sendResponse(response);
        this.launchReady = true;

        if (args.stopOnEntry === true) {
            this.emitStopped('entry');
        } else {
            this.autoContinuePending = true;
            this.maybeAutoContinue();
        }
    }

    protected configurationDoneRequest(
        response: DebugProtocol.ConfigurationDoneResponse,
        _args: DebugProtocol.ConfigurationDoneArguments
    ) {
        this.configurationDone = true;
        this.sendResponse(response);
        this.maybeAutoContinue();
    }

    private maybeAutoContinue() {
        if (!this.autoContinuePending) return;
        if (!this.launchReady) return;
        if (!this.configurationDone) return;

        // La VM entra inizialmente in pausa sul primo statement.
        // Se su quella riga c'e' un breakpoint, non auto-continuare.
        const state = this.getState();
        if (this.breakpoints.has(state.line)) {
            this.autoContinuePending = false;
            this.emitStopped('breakpoint');
            return;
        }

        this.autoContinuePending = false;
        this._doContinue();
    }

    /* ── Continue (F5) ── */
    protected continueRequest(
        response: DebugProtocol.ContinueResponse,
        _args:    DebugProtocol.ContinueArguments
    ) {
        log('continueRequest');
        response.body = { allThreadsContinued: true };
        this.sendResponse(response);
        const state = this.getState();
        if (this.breakpoints.has(state.line)) {
            vm_debug_ignore_breakpoint_once(this.dbg, state.line);
        }
        this._doContinue(state.line, true, 0);
    }

    private _doContinue(
        originLine?: number,
        collapseSameLineStops: boolean = false,
        depth: number = 0
    ) {
        runContinueInWorker(this.dbgPtr)
            .then((line) => {
                log(`_doContinue: line=${line}`);
                if (line < 0) {
                log('VM terminata');
                this.stopOutputPipe();

                // FIX: se la pipe ha già consegnato output, non flusare out_buf
                // per evitare duplicati — out_buf contiene gli stessi dati della pipe.
                const firstFlush  = this.pipeHasEmittedOutput ? 0 : this.flushVmOutputBuffer();
                this.clearTerminationTimer();
                this.terminationTimer = setTimeout(() => {
                    (async () => {
                        this.terminationTimer = null;
                        const secondFlush = this.pipeHasEmittedOutput ? 0 : this.flushVmOutputBuffer();
                        await this.flushPipeFdBestEffort();
                        const thirdFlush  = this.pipeHasEmittedOutput ? 0 : this.flushVmOutputBuffer();
                        if (!this.pipeHasEmittedOutput &&
                            (firstFlush + secondFlush + thirdFlush) === 0) {
                            this.emitFallbackFinalDump();
                        }
                        this.sendEvent(new TerminatedEvent());
                        })().catch((e: any) => {
                            log(`flushPipeFdBestEffort error: ${e?.message || e}`);
                            this.sendEvent(new TerminatedEvent());
                        });
                    }, 150);
                } else if (collapseSameLineStops &&
                           originLine !== undefined &&
                           line === originLine &&
                           !this.breakpoints.has(line) &&
                           depth < 64) {
                    // Collassa stop duplicati sulla stessa riga sorgente
                    // (es. FROM/LOOP con piu' istruzioni bytecode sulla stessa linea).
                    this._doContinue(originLine, true, depth + 1);
                } else {
                    this.emitStopped('breakpoint');
                }
            })
            .catch((e) => {
                log(`_doContinue error: ${e.message}`);
                this.sendOutput(`Errore VM: ${e.message}`, 'stderr');
                this.sendEvent(new TerminatedEvent());
            });
    }

    /* ── Next (F10) ── */
    protected nextRequest(
        response: DebugProtocol.NextResponse,
        args:     DebugProtocol.NextArguments
    ) {
        this.sendResponse(response);
        log(`vm_debug_step_thread ${args.threadId}`);
        let line: number;
        try {
            // passo del solo thread scelto; gli altri restano dove sono
            line = vm_debug_step_thread(this.dbg, args.threadId || 1);
            this.reportLastCommand();
            log(`step ritorna: ${line}`);
        } catch (e: any) {
            log('CRASH step: ' + e.message);
            this.sendOutput(`CRASH step: ${e.message}`, 'stderr');
            return;
        }

        if (line < 0) {
            this.sendEvent(new TerminatedEvent());
        } else {
            this.emitStopped('step');
        }
    }

    private reportStepBackRefusal() {
        this.reportLastCommand();
    }

    /* ── stepIn / stepOut: come next, sul thread scelto ── */
    protected stepInRequest(response: DebugProtocol.StepInResponse, args: DebugProtocol.StepInArguments) {
        this.nextRequest(response as DebugProtocol.NextResponse, { threadId: args.threadId });
    }

    protected stepOutRequest(response: DebugProtocol.StepOutResponse, args: DebugProtocol.StepOutArguments) {
        this.nextRequest(response as DebugProtocol.NextResponse, { threadId: args.threadId });
    }

    /* ── StepBack ── */
    protected stepBackRequest(
        response: DebugProtocol.StepBackResponse,
        args:     DebugProtocol.StepBackArguments
    ) {
        log(`vm_debug_step_back_thread ${args.threadId}`);
        let line: number;
        try {
            // l'ultima azione del thread scelto; un rendez-vous si disfa
            // insieme al partner, o si rifiuta se il partner e' andato oltre
            line = vm_debug_step_back_thread(this.dbg, args.threadId || 1);
            log(`step_back ritorna: ${line}`);
        } catch (e: any) {
            log('CRASH step_back: ' + e.message);
            this.sendOutput(`CRASH step_back: ${e.message}`, 'stderr');
            return;
        }
        // L'interprete ha eseguito l'inversa dell'istruzione precedente; se il
        // passo non era possibile resta fermo e ne spiega il motivo.
        this.reportStepBackRefusal();
        this.sendResponse(response);
        this.invalidateState();
        this.emitStopped('step');
    }

    protected reverseContinueRequest(
        response: DebugProtocol.ReverseContinueResponse,
        _args: DebugProtocol.ReverseContinueArguments
    ) {
        this.sendResponse(response);
        log('vm_debug_continue_inverse');
        let line: number;
        try {
            line = vm_debug_continue_inverse(this.dbg);
            log(`continue_inverse ritorna: ${line}`);
        } catch (e: any) {
            log('CRASH continue_inverse: ' + e.message);
            this.sendOutput(`CRASH continue_inverse: ${e.message}`, 'stderr');
            return;
        }

        this.reportStepBackRefusal();
        this.sendEvent(new InvalidatedEvent(['variables', 'registers']));
        this.sendEvent(new InvalidatedEvent(['stacks']));
        this.emitStopped('step');
    }

    /* ── Threads ── */
    protected threadsRequest(response: DebugProtocol.ThreadsResponse) {
        const ths = this.getThreads();
        response.body = {
            threads: ths.length
                ? ths.map(t => new Thread(t.id, `${t.name} (${t.state}, line ${t.line})`))
                : [new Thread(1, 'main')]
        };
        this.sendResponse(response);
    }

    /* ── StackTrace ── */
    protected stackTraceRequest(
        response: DebugProtocol.StackTraceResponse,
        args:     DebugProtocol.StackTraceArguments
    ) {
        // Un frame per thread: il suo id e' quello del thread, cosi' scopes e
        // variables sanno di chi sono.
        const th    = this.getThreads().find(t => t.id === args.threadId);
        const state = th ? { line: th.line, frame: th.frame } : this.getState();
        const src   = new Source(path.basename(this.sourceFile), this.sourceFile);
        const frame = new StackFrame(th ? th.id : 1, state.frame, src, state.line);
        response.body = { stackFrames: [frame], totalFrames: 1 };
        this.sendResponse(response);
    }

    /* ── Scopes ── */
    protected scopesRequest(
        response: DebugProtocol.ScopesResponse,
        args:     DebugProtocol.ScopesArguments
    ) {
        response.body = { scopes: [new Scope('Locals', args.frameId || 1, false)] };
        this.sendResponse(response);
    }

    /* ── Variables ── */
    protected variablesRequest(
        response: DebugProtocol.VariablesResponse,
        args:     DebugProtocol.VariablesArguments
    ) {
        const vars = this.getVariables(args.variablesReference || 0);
        response.body = {
            variables: vars.map(v => ({
                name:               v.name,
                value:              JSON.stringify(v.value),
                variablesReference: 0,
            }))
        };
        this.sendResponse(response);
    }

    /* ── SetBreakpoints ── */
    protected setBreakPointsRequest(
        response: DebugProtocol.SetBreakpointsResponse,
        args:     DebugProtocol.SetBreakpointsArguments
    ) {
        if (this.dbg) vm_debug_clear_all_breakpoints(this.dbg);
        this.breakpoints.clear();

        const bps = (args.breakpoints || []).map(bp => {
            if (this.dbg) vm_debug_set_breakpoint(this.dbg, bp.line);
            this.breakpoints.add(bp.line);
            log(`Breakpoint @ ${bp.line}`);
            return { verified: true, line: bp.line };
        });

        response.body = { breakpoints: bps };
        this.sendResponse(response);
    }

    /* ── Disconnect ── */
    protected disconnectRequest(
        response: DebugProtocol.DisconnectResponse,
        _args:    DebugProtocol.DisconnectArguments
    ) {
        this.clearTerminationTimer();
        this.stopOutputPipe();
        if (this.dbg) {
            vm_debug_stop(this.dbg);
            vm_debug_free(this.dbg);
            this.dbg = null;
        }
        this.sendResponse(response);
    }

    /* ── Helper: JSON dalla VM, di qualunque lunghezza ──
       La VM restituisce la lunghezza completa del JSON, come snprintf: se non
       entrava nel buffer si riprova con uno della misura giusta, invece di
       leggere un JSON troncato. */
    private readJson(fn: (dbg: any, out: Buffer, sz: number) => number): string {
        let buf = Buffer.alloc(65536);
        const n = fn(this.dbg, buf, buf.length);
        if (n >= buf.length) {
            buf = Buffer.alloc(n + 1);
            fn(this.dbg, buf, buf.length);
        }
        return buf.toString('utf-8').replace(/\0.*$/, '');
    }

    /* ── Helper: stato corrente ── */
    private getState(): { line: number; frame: string } {
        if (!this.dbg) return { line: 0, frame: 'main' };
        try {
            const json = JSON.parse(this.readJson(vm_debug_dump_json_ext));
            return { line: json.line, frame: json.frame };
        } catch {
            return { line: 0, frame: 'main' };
        }
    }

    /* ── Helper: variabili (del frame del thread tid, se dato) ── */
    private getVariables(tid: number = 0): any[] {
        if (!this.dbg) return [];
        try {
            if (tid > 0) {
                return JSON.parse(this.readJson((d, out, sz) => vm_debug_vars_json_thread_ext(d, tid, out, sz)));
            }
            return JSON.parse(this.readJson(vm_debug_vars_json_ext));
        } catch {
            return [];
        }
    }

    /* ── Helper: thread vivi (main e i rami dei par in corso) ── */
    private getThreads(): { id: number; name: string; state: string; line: number; frame: string }[] {
        if (!this.dbg) return [];
        try {
            return JSON.parse(this.readJson(vm_debug_threads_json_ext));
        } catch {
            return [];
        }
    }

    /* ── Richieste DAP custom ──
       kairos.undoCausal    {threadId?, line}: disfa l'ultima azione eseguita
                            alla riga (nel thread dato, o nel primo che l'ha
                            eseguita) e tutto cio' che ne dipende; gli altri
                            thread restano com'erano.
       kairos.previewCausal {threadId?, line}: che cosa disferebbe, senza
                            disfare nulla (JSON della VM nel body). */
    protected customRequest(command: string, response: DebugProtocol.Response, args: any) {
        if (!this.dbg) {
            this.sendErrorResponse(response, 1, 'no debug session');
            return;
        }
        const line = Number(args?.line || 0);
        const tid  = Number(args?.threadId || 0);
        if (command === 'kairos.previewCausal') {
            const th = vm_debug_find_action_thread(this.dbg, tid, line);
            if (!th) {
                response.body = { ok: false, error: `no executed action at line ${line}` };
            } else {
                const idx = vm_debug_find_action(this.dbg, th, line);
                try {
                    response.body = JSON.parse(this.readJson(
                        (d, out, sz) => vm_debug_causal_preview_json_ext(d, th, idx, out, sz)));
                } catch (e: any) {
                    response.body = { ok: false, error: e.message };
                }
            }
            this.sendResponse(response);
            return;
        }
        if (command === 'kairos.undoCausal') {
            log(`vm_debug_undo_causal_line tid=${tid} line=${line}`);
            const errBuf = Buffer.alloc(8192);
            let r: number;
            try {
                r = vm_debug_undo_causal_line(this.dbg, tid, line);
            } catch (e: any) {
                this.sendErrorResponse(response, 1, `causal undo: ${e.message}`);
                return;
            }
            const n = vm_debug_error_ext(this.dbg, errBuf, errBuf.length);
            const err = n > 0 ? errBuf.toString('utf-8', 0, Math.min(n, errBuf.length - 1)) : '';
            const rb = Buffer.alloc(8192);
            const rn = vm_debug_report_ext(this.dbg, rb, rb.length);
            const report = rn > 0 ? rb.toString('utf-8', 0, rn) : '';
            response.body = { ok: !err, line: r, error: err, report };
            this.sendResponse(response);
            this.reportLastCommand();
            if (r < 0) {
                this.sendEvent(new TerminatedEvent());
                return;
            }
            this.invalidateState();
            this.emitStopped('step');
            return;
        }
        super.customRequest(command, response, args);
    }
}

/* ── Avvia la sessione DAP ── */
const session = new KairosDebugSession();
session.start(process.stdin, process.stdout);
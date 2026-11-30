import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ArrowLeft, SkipBack, SkipForward, Play, Pause } from 'lucide-react';
import { useSentenceSplitter } from '../hooks/useSentenceSplitter';
import { AuditService } from '../services/AuditService';
import { useAzureVoices } from '../hooks/useAzureVoices';
import { apiFetch } from '../lib/api';
import { findVoice, getEffectiveVoiceId, getVoiceOptions } from '../lib/voices';
import './ReaderView.css';

interface ReaderViewProps {
    content: string;
    readingLanguage: 'english' | 'french';
    onFinish: () => void;
    onBack: () => void;
    /** Pre-fetched TTS blob URL for sentence 0, fetched while on the input screen */
    prewarmBlob?: { blob: Blob; voice: string; lang: string } | null;
    /** Ref to the in-flight prewarm Promise (may still be pending when ReaderView mounts) */
    prewarmPromiseRef?: React.RefObject<Promise<{ blob: Blob; voice: string; lang: string }> | null>;
    /** Original PDF file — when present, enables split-screen PDF viewer */
    pdfFile?: File | null;
    /** Extracted text per page — used to map sentences to PDF pages */
    pdfPageTexts?: string[] | null;
}

// ── PDF Panel ────────────────────────────────────────────────────
interface PdfPanelProps {
    pdfFile: File;
    currentPage: number; // 0-indexed
}

function PdfPanel({ pdfFile, currentPage }: PdfPanelProps) {
    const [numPages, setNumPages] = useState(0);
    const containerRef = useRef<HTMLDivElement>(null);
    const pageContainerRefs = useRef<(HTMLDivElement | null)[]>([]);
    const canvasRefs = useRef<(HTMLCanvasElement | null)[]>([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pdfDocRef = useRef<any>(null);

    // Phase 1: load PDF document and get page count
    useEffect(() => {
        let cancelled = false;
        const blobUrl = URL.createObjectURL(pdfFile);

        const load = async () => {
            try {
                const pdfjsLib = await import('pdfjs-dist');
                const pdfWorker = await import('pdfjs-dist/build/pdf.worker.min?url');
                pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker.default;
                const pdf = await pdfjsLib.getDocument({ url: blobUrl }).promise;
                if (cancelled) return;
                pdfDocRef.current = pdf;
                setNumPages(pdf.numPages);
            } catch (e) {
                console.error('[PdfPanel] load error', e);
            } finally {
                URL.revokeObjectURL(blobUrl);
            }
        };

        load();
        return () => { cancelled = true; };
    }, [pdfFile]);

    // Phase 2: render pages to canvases after numPages is set (canvases exist in DOM)
    useEffect(() => {
        if (!pdfDocRef.current || numPages === 0) return;
        let cancelled = false;

        const renderAll = async () => {
            const pdf = pdfDocRef.current;
            const paneWidth = containerRef.current ? containerRef.current.clientWidth - 32 : 600;

            for (let i = 1; i <= numPages; i++) {
                if (cancelled) break;
                try {
                    const page = await pdf.getPage(i);
                    if (cancelled) break;
                    const canvas = canvasRefs.current[i - 1];
                    if (!canvas) continue;

                    const unscaled = page.getViewport({ scale: 1 });
                    const scale = Math.max(0.5, paneWidth / unscaled.width);
                    const vp = page.getViewport({ scale });

                    canvas.width = vp.width;
                    canvas.height = vp.height;
                    const ctx = canvas.getContext('2d');
                    if (!ctx) continue;
                    await page.render({ canvasContext: ctx, viewport: vp }).promise;
                } catch (e) {
                    console.debug('[PdfPanel] render error page', i, e);
                }
            }
        };

        renderAll();
        return () => { cancelled = true; };
    }, [numPages]);

    // Auto-scroll to current page
    useEffect(() => {
        const el = pageContainerRefs.current[currentPage];
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, [currentPage]);

    if (numPages === 0) {
        return (
            <div className="pdf-loading">
                <div className="pdf-loading-spinner" />
                <span>Loading PDF…</span>
            </div>
        );
    }

    return (
        <div ref={containerRef} className="pdf-pages-container">
            {Array.from({ length: numPages }, (_, i) => (
                <div
                    key={i}
                    ref={el => { pageContainerRefs.current[i] = el; }}
                    className={`pdf-page-wrapper ${i === currentPage ? 'pdf-page-current' : ''}`}
                >
                    <div className="pdf-page-label">Page {i + 1}</div>
                    <canvas
                        ref={el => { canvasRefs.current[i] = el; }}
                        className="pdf-page-canvas"
                    />
                </div>
            ))}
        </div>
    );
}

type CacheItem = {
    idx: number;
    url: string;
    blob: Blob;
    byteLength: number;
    contentType: string;
    createdAt: number;
};

const MAX_CACHE = 6;

function nowMs() {
    return performance.now();
}

function safeRevoke(url: string | null) {
    if (!url) return;
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
}

function assertAudioContentType(ct: string | null): string {
    const safe = (ct ?? "").toLowerCase();
    if (!safe.startsWith("audio/")) return "audio/mpeg";
    return safe.split(";")[0].trim();
}

function blobUrlFrom(buf: ArrayBuffer, contentType: string) {
    const blob = new Blob([buf], { type: contentType });
    return { blob, url: URL.createObjectURL(blob), byteLength: buf.byteLength, contentType };
}

// Estimates syllable count for a word — a better proxy for spoken duration than char count.
// e.g. "the" → 1, "beautiful" → 3, "strength" → 1
function estimateSyllables(word: string): number {
    const w = word.toLowerCase().replace(/[^a-z]/g, '');
    if (w.length === 0) return 1;
    if (w.length <= 3) return 1;
    const groups = w.match(/[aeiouy]+/g);
    let count = groups ? groups.length : 1;
    // Silent trailing 'e': "cake" → 1 syllable, not 2
    if (w.endsWith('e') && count > 1) count--;
    return Math.max(1, count);
}

export default function ReaderView({ content, readingLanguage, onFinish, onBack, prewarmBlob, prewarmPromiseRef, pdfFile, pdfPageTexts }: ReaderViewProps) {
    // Capture prewarm in a ref so playIndex can read the latest value without stale closure
    const prewarmRef = useRef(prewarmBlob ?? null);
    // Keep ref in sync if the blob resolves after mount (React state update)
    useEffect(() => { prewarmRef.current = prewarmBlob ?? null; }, [prewarmBlob]);
    const effectiveContent = content?.trim() || "Hello, this is a playback test.";
    const { original: sentences, spoken: sentencesSpoken } = useSentenceSplitter(effectiveContent);

    const [playbackState, setPlaybackState] = useState<'idle' | 'loading' | 'playing' | 'paused' | 'completed' | 'error'>('idle');
    const [currentSentenceIdx, setCurrentSentenceIdx] = useState(-1);
    const [speed, setSpeed] = useState(1);
    const [lastError, setLastError] = useState<string | null>(null);
    const isAzureAvailable = useAzureVoices();
    const voiceLang = readingLanguage === 'french' ? 'fr' : 'en';
    const [voiceUI, setVoiceUI] = useState<string>(() =>
        getEffectiveVoiceId(localStorage.getItem('playlearn_voice'), voiceLang, isAzureAvailable)
    );
    const voiceOptions = getVoiceOptions(isAzureAvailable === true, voiceLang);
    const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
    const handleSpeedToggle = () => {
        const nextIdx = (SPEEDS.indexOf(speed) + 1) % SPEEDS.length;
        setSpeed(SPEEDS[nextIdx]);
    };

    // Technical Audit State
    const [_ttsLatencyAvg, setTtsLatencyAvg] = useState(0);
    void _ttsLatencyAvg; // used by setTtsLatencyAvg in fetchTts
    const [isSlowBackend, setIsSlowBackend] = useState(false);

    const audioRef = useRef<HTMLAudioElement | null>(null);
    const runIdRef = useRef(0);
    const isStoppedRef = useRef(true);
    const currentObjectUrlRef = useRef<string | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const inFlightPlayRef = useRef<Promise<void> | null>(null);
    const voiceRef = useRef<string>(voiceUI);

    // Once Azure availability is known, apply the language default (or drop an
    // Azure voice that can't be served).
    useEffect(() => {
        const effective = getEffectiveVoiceId(localStorage.getItem('playlearn_voice'), voiceLang, isAzureAvailable);
        if (effective !== voiceRef.current) {
            voiceRef.current = effective;
            setVoiceUI(effective);
        }
    }, [isAzureAvailable, voiceLang]);

    const [sentenceProgress, setSentenceProgress] = useState(0);
    const animationFrameRef = useRef<number>(0);

    const sessionStartTimeRef = useRef<number>(Date.now());
    const maxSpeedUsedRef = useRef<number>(speed);
    const replayCountRef = useRef<number>(0);
    const highestSentenceIdxRef = useRef<number>(0);
    const hasLoggedSessionRef = useRef<boolean>(false);

    const cacheRef = useRef<Map<number, CacheItem>>(new Map());
    const sentenceRefs = useRef<(HTMLSpanElement | null)[]>([]);

    // ── PDF split-screen ─────────────────────────────────────────
    const hasPdf = !!pdfFile;
    const [showPdf, setShowPdf] = useState(true); // mobile toggle

    // Map each sentence to a 0-indexed PDF page using cumulative char offsets
    const sentencePageMap = useMemo<number[]>(() => {
        if (!pdfPageTexts || pdfPageTexts.length === 0) return sentences.map(() => 0);
        let offset = 0;
        const pageEndOffsets = pdfPageTexts.map(pt => { offset += pt.length + 2; return offset; });
        let searchPos = 0;
        return sentences.map(sentence => {
            const probe = sentence.trim().substring(0, 50);
            const found = content.indexOf(probe, Math.max(0, searchPos - 200));
            const charPos = found !== -1 ? found : searchPos;
            if (found !== -1) searchPos = found + probe.length;
            const pageIdx = pageEndOffsets.findIndex(end => charPos < end);
            return Math.max(0, pageIdx === -1 ? pdfPageTexts.length - 1 : pageIdx);
        });
    }, [sentences, pdfPageTexts, content]);

    const currentPage = currentSentenceIdx >= 0 ? (sentencePageMap[currentSentenceIdx] ?? 0) : 0;

    const handleVoiceChange = (newVoice: string) => {
        if (newVoice === voiceUI) return;
        setVoiceUI(newVoice);
        voiceRef.current = newVoice;
        localStorage.setItem('playlearn_voice', newVoice);
        for (const item of cacheRef.current.values()) safeRevoke(item.url);
        cacheRef.current.clear();
    };

    useEffect(() => {
        if (currentSentenceIdx >= 0 && sentenceRefs.current[currentSentenceIdx]) {
            const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            sentenceRefs.current[currentSentenceIdx]?.scrollIntoView({
                behavior: prefersReducedMotion ? "auto" : "smooth",
                block: "center"
            });
        }
    }, [currentSentenceIdx]);

    // RAF loop ref — runs while audio is playing to animate sentence progress bar
    const rafLoopRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        const a = new Audio();
        a.preload = "auto";
        audioRef.current = a;

        const loop = () => {
            if (audioRef.current && audioRef.current.duration > 0 && !audioRef.current.paused) {
                setSentenceProgress(audioRef.current.currentTime / audioRef.current.duration);
            }
            animationFrameRef.current = requestAnimationFrame(loop);
        };
        rafLoopRef.current = loop;

        // NOTE: We intentionally do NOT set onplaying/onpause/onended/onerror here.
        // Those handlers are set per-sentence inside playIndex so they capture the
        // correct runId/idx closure. Setting them globally here conflicts with
        // per-sentence handlers and causes the freeze-on-error bug.

        const cacheSnapshot = cacheRef.current;

        return () => {
            a.onplaying = null;
            a.onpause = null;
            a.onended = null;
            a.onerror = null;

            const urlToRevoke = currentObjectUrlRef.current;
            const itemsToRevoke = Array.from(cacheSnapshot.values());

            // Defers cleanup to prevent unhandled extension promises
            setTimeout(() => {
                try {
                    a.pause();
                    a.removeAttribute("src");
                    a.load();
                } catch (e) {
                    console.debug("[PlayLearn] Ignored extension channel error on unmount", e);
                }
                safeRevoke(urlToRevoke);
                for (const item of itemsToRevoke) safeRevoke(item.url);
            }, 0);

            audioRef.current = null;
            cancelAnimationFrame(animationFrameRef.current);
        };
    }, []);

    const stop = useCallback(() => {
        isStoppedRef.current = true;
        runIdRef.current += 1;

        abortRef.current?.abort();
        abortRef.current = null;

        const a = audioRef.current;
        if (a) {
            a.onplaying = null;
            a.onpause = null;
            a.onended = null;
            a.onerror = null;

            try {
                a.pause();
                a.currentTime = 0;
                a.removeAttribute("src");
                a.load();
            } catch (e) {
                console.debug("[PlayLearn] Ignored extension channel error on stop", e);
            }
        }

        safeRevoke(currentObjectUrlRef.current);
        currentObjectUrlRef.current = null;

        for (const item of cacheRef.current.values()) safeRevoke(item.url);
        cacheRef.current.clear();

        setPlaybackState("idle");
        setLastError(null);
        setCurrentSentenceIdx(-1);
    }, []);

    /**
     * Fetches the audio for one sentence (with retries).
     * Returns null when the backend answers 204: nothing is left to speak once
     * URLs, emails and Markdown are stripped (e.g. a sentence that is only a link).
     */
    const fetchTts = useCallback(async (text: string, signal: AbortSignal): Promise<{ buf: ArrayBuffer; contentType: string } | null> => {
        const MAX_RETRIES = 3;
        let lastErr: Error = new Error("unknown");

        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            if (attempt > 0) {
                const delayMs = 500 * 2 ** (attempt - 1); // 500ms, then 1000ms
                await new Promise<void>((res) => setTimeout(res, delayMs));
                if (signal.aborted) throw new DOMException("Aborted", "AbortError");
            }

            try {
                const fetchStartMs = nowMs();
                console.log(`[PlayLearn] fetching TTS (attempt ${attempt + 1}): "${text}"`);

                const fetchPromise = apiFetch('/api/tts', {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ text, voice: voiceRef.current, lang: readingLanguage === 'french' ? 'fr' : 'en' }),
                    signal,
                });

                const timeoutPromise = new Promise<Response>((_, reject) =>
                    setTimeout(() => reject(new Error('TTS request timed out after 15s')), 15000)
                );

                const res = await Promise.race([fetchPromise, timeoutPromise]);

                const ct = res.headers.get("content-type");
                console.log(`[PlayLearn] status`, res.status, ct);

                if (res.status === 204) return null;

                if (!res.ok) {
                    const errText = await res.text();
                    throw new Error(`TTS HTTP ${res.status} (${ct ?? "no-ct"}): ${errText}`);
                }

                const buf = await res.arrayBuffer();
                console.log("[PlayLearn] bytes received:", buf.byteLength);

                if (buf.byteLength < 1000) {
                    throw new Error(`TTS returned too few bytes: ${buf.byteLength}`);
                }

                const latency = nowMs() - fetchStartMs;
                setTtsLatencyAvg(prev => {
                    const newAvg = prev === 0 ? latency : (prev * 0.7 + latency * 0.3);
                    if (newAvg > 3000 && !isSlowBackend) {
                        setIsSlowBackend(true);
                    }
                    return newAvg;
                });

                return { buf, contentType: assertAudioContentType(ct) };
            } catch (err: unknown) {
                if (err instanceof Error && err.name === "AbortError") throw err;
                lastErr = err instanceof Error ? err : new Error(String(err));
                console.warn(`[PlayLearn] TTS attempt ${attempt + 1} failed: ${lastErr.message}`);
            }
        }

        throw lastErr;
    }, [isSlowBackend, readingLanguage]);

    const prefetchSingle = useCallback(
        async (j: number, myRunId: number) => {
            if (isStoppedRef.current || runIdRef.current !== myRunId) return;
            if (j < 0 || j >= sentencesSpoken.length) return;
            if (cacheRef.current.has(j)) return;

            // evict oldest if at capacity
            if (cacheRef.current.size >= MAX_CACHE) {
                const oldest = [...cacheRef.current.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
                if (oldest) {
                    cacheRef.current.delete(oldest.idx);
                    safeRevoke(oldest.url);
                }
            }

            const ac = abortRef.current;
            if (!ac) return;

            const rawText = sentencesSpoken[j]?.trim() || "";
            const safeText = rawText.length > 0 ? rawText : "Test.";

            try {
                const audio = await fetchTts(safeText, ac.signal);
                if (isStoppedRef.current || runIdRef.current !== myRunId) return;
                if (!audio) return; // nothing to speak; playIndex skips this sentence

                const built = blobUrlFrom(audio.buf, audio.contentType);
                cacheRef.current.set(j, {
                    idx: j,
                    url: built.url,
                    blob: built.blob,
                    byteLength: built.byteLength,
                    contentType: built.contentType,
                    createdAt: Date.now(),
                });
                console.log("[PlayLearn] prefetched idx=", j, "bytes=", built.byteLength);
            } catch (err: unknown) {
                const errMsg = err instanceof Error ? err.message : String(err);
                console.debug(`[PlayLearn] prefetch failed for idx ${j}: ${errMsg}`);
                // Will naturally retry on play miss
            }
        },
        [fetchTts, sentencesSpoken]
    );

    const playIndex = useCallback(async (idx: number, runIdAtStart: number): Promise<void> => {
        if (isStoppedRef.current) return;
        if (runIdRef.current !== runIdAtStart) return;

        if (idx < 0 || idx >= sentences.length) {
            setPlaybackState("completed");
            setCurrentSentenceIdx(-1);
            if (!hasLoggedSessionRef.current) {
                hasLoggedSessionRef.current = true;
                AuditService.logSession({
                    durationSeconds: Math.max(1, Math.round((Date.now() - sessionStartTimeRef.current) / 1000)),
                    sentencesRead: highestSentenceIdxRef.current + 1,
                    maxSpeedUsed: maxSpeedUsedRef.current,
                    replayCount: replayCountRef.current
                });
            }
            onFinish();
            return;
        }

        if (idx > highestSentenceIdxRef.current) highestSentenceIdxRef.current = idx;
        setPlaybackState("loading");
        const t0 = nowMs();

        const a = audioRef.current;
        if (!a) return;
        a.playbackRate = speed;

        // ── RESOLVE AUDIO SOURCE ──
        const currentLang = readingLanguage === 'french' ? 'fr' : 'en';
        const isIdx0 = idx === 0;

        // Helper: check if a resolved prewarm result matches current voice/lang
        const prewarmFits = (p: { blob: Blob; voice: string; lang: string } | null | undefined): p is { blob: Blob; voice: string; lang: string } =>
            !!p && p.voice === voiceRef.current && p.lang === currentLang;

        let audioUrlToPlay: string | null = null;

        // 1. Check runtime cache first (for all indices)
        const cached = cacheRef.current.get(idx);
        if (cached) {
            console.log(`[PlayLearn] cache hit idx=${idx} bytes=${cached.byteLength}`);
            audioUrlToPlay = cached.url;
            cacheRef.current.delete(idx);
        }
        // 2. Otherwise check prewarm for idx=0
        else if (isIdx0) {
            if (prewarmFits(prewarmRef.current)) {
                console.log('[PlayLearn] PREWARM HIT (blob ready) for idx=0 — skipping TTS fetch');
                audioUrlToPlay = URL.createObjectURL(prewarmRef.current.blob);
            } else if (prewarmPromiseRef?.current) {
                console.log('[PlayLearn] PREWARM AWAITING in-flight promise for idx=0');
                try {
                    const result = await prewarmPromiseRef.current;
                    prewarmPromiseRef.current = null;
                    if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;
                    if (prewarmFits(result)) {
                        console.log('[PlayLearn] PREWARM HIT (awaited) for idx=0, bytes ready');
                        audioUrlToPlay = URL.createObjectURL(result.blob);
                    } else {
                        console.log(`[PlayLearn] PREWARM MISMATCH!`);
                    }
                } catch {
                    // Promise rejected — fall through
                }
            }
        }

        // 3. Fallback fetch fresh
        if (!audioUrlToPlay) {
            console.log(`[PlayLearn] cache miss idx=${idx} fetching fresh...`);
            const text = sentencesSpoken[idx]?.trim() || "Test.";
            try {
                const ac = abortRef.current;
                if (!ac) return;
                const audio = await fetchTts(text, ac.signal);
                if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;
                if (!audio) {
                    // Nothing to speak (e.g. the sentence is only a URL): move on.
                    console.log(`[PlayLearn] nothing to speak at idx=${idx}, skipping`);
                    void playIndex(idx + 1, runIdAtStart);
                    return;
                }
                const built = blobUrlFrom(audio.buf, audio.contentType);
                audioUrlToPlay = built.url;
            } catch (e: unknown) {
                if (isStoppedRef.current) return;
                if ((e instanceof Error ? e.name : '') === 'AbortError') return;
                setPlaybackState('error');
                setLastError(`Fetch error: ${e instanceof Error ? e.message : String(e)}`);
                return;
            }
        }

        safeRevoke(currentObjectUrlRef.current);
        currentObjectUrlRef.current = audioUrlToPlay;
        a.src = currentObjectUrlRef.current;
        // Don't call a.load() — assigning .src triggers auto-load per the HTML spec.
        // An explicit load() starts the decoder immediately, causing a race where the
        // playback position advances past 0 before a.play() is called, clipping the
        // first words of the sentence.

        if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;

        // Assign per-sentence event handlers. These MUST be set here (not globally)
        // so they capture the correct runId and idx — preventing stale closures from
        // the previous sentence from interfering with the current one.
        a.onerror = () => {
            // Clear handlers immediately so they don't fire again on next sentence
            a.onerror = null;
            a.onended = null;
            a.onplaying = null;
            a.onpause = null;
            cancelAnimationFrame(animationFrameRef.current);
            if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;
            const errCode = a.error?.code ?? '?';
            const errMsg = a.error?.message || 'Media decoding failed';
            console.error(`[PlayLearn] Audio element error idx=${idx} code=${errCode}:`, errMsg);
            // Instead of hard-stopping, try to skip to next sentence
            const next = idx + 1;
            if (next < sentences.length) {
                console.log(`[PlayLearn] Skipping errored sentence, trying idx=${next}`);
                void playIndex(next, runIdAtStart);
            } else {
                setPlaybackState('error');
                setLastError(`Audio error at sentence ${idx}: ${errMsg}`);
            }
        };

        a.onplaying = () => {
            if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;
            setPlaybackState('playing');
            cancelAnimationFrame(animationFrameRef.current);
            const loop = rafLoopRef.current;
            if (loop) animationFrameRef.current = requestAnimationFrame(loop);
        };

        a.onpause = () => {
            if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;
            setPlaybackState(s => s === 'playing' ? 'paused' : s);
            cancelAnimationFrame(animationFrameRef.current);
        };

        a.onended = () => {
            // Tear down handlers immediately — prevents stale handlers firing on next .src assignment
            a.onended = null;
            a.onerror = null;
            a.onplaying = null;
            a.onpause = null;
            // Cancel RAF — onended does not fire onpause, so we must stop manually
            cancelAnimationFrame(animationFrameRef.current);
            if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;
            const tgap = nowMs();

            if (idx >= sentences.length - 1) {
                console.log("[PlayLearn] FINAL sentence reached.");

                // Defers cleanup to prevent unhandled extension promises
                setTimeout(() => {
                    try {
                        a.pause();
                        a.removeAttribute("src");
                        a.load();
                    } catch (e) {
                        console.debug("[PlayLearn] Ignored extension channel error on finish", e);
                    }
                    safeRevoke(currentObjectUrlRef.current);
                    currentObjectUrlRef.current = null;
                }, 0);

                setPlaybackState("completed");
                setCurrentSentenceIdx(-1);
                if (!hasLoggedSessionRef.current) {
                    hasLoggedSessionRef.current = true;
                    AuditService.logSession({
                        durationSeconds: Math.max(1, Math.round((Date.now() - sessionStartTimeRef.current) / 1000)),
                        sentencesRead: highestSentenceIdxRef.current + 1,
                        maxSpeedUsed: maxSpeedUsedRef.current,
                        replayCount: replayCountRef.current
                    });
                }
                onFinish();
                return;
            }

            const next = idx + 1;
            void playIndex(next, runIdAtStart).then(() => {
                console.log(`[PlayLearn] Gap ms for idx ${next}: ${Math.round(nowMs() - tgap)}ms`);
            });
        };

        try {
            a.muted = false;
            a.volume = 1;
            // Note: do NOT set a.currentTime = 0 here — the browser resets the
            // media position when .src is assigned. Calling currentTime=0 before
            // the media is ready can trigger a spurious 'seeking' event that delays
            // play() and causes a freeze on some browsers.
            inFlightPlayRef.current = a.play();
            await inFlightPlayRef.current;
            // Audio is now confirmed playing — update the visual highlight here, not before
            // a.play(), so the sentence highlight and word progress appear in sync with
            // what the listener actually hears.
            if (isStoppedRef.current || runIdRef.current !== runIdAtStart) return;
            setCurrentSentenceIdx(idx);
            setSentenceProgress(0);
            console.log(`[PlayLearn] play started idx=${idx} ttfs_ms=${Math.round(nowMs() - t0)}ms`);

            // N is now playing — kick off lookahead prefetches so N+1 is ready before N ends.
            // N+1 immediately (highest priority, no competition with current fetch).
            // N+2 after 300ms to avoid competing with N+1's fetch.
            if (!isStoppedRef.current && runIdRef.current === runIdAtStart) {
                void prefetchSingle(idx + 1, runIdAtStart);
                setTimeout(() => {
                    if (!isStoppedRef.current && runIdRef.current === runIdAtStart) {
                        void prefetchSingle(idx + 2, runIdAtStart);
                    }
                }, 300);
            }
        } catch (e: unknown) {
            if (isStoppedRef.current || runIdRef.current !== runIdAtStart) {
                console.debug("[PlayLearn] a.play() rejected but run was stopped. Ignoring error.");
                return;
            }
            setPlaybackState("error");
            const errName = e instanceof Error ? e.name : "Error";
            const errMsg = e instanceof Error ? e.message : String(e);
            const errorMsg = `play() rejected: ${errName} ${errMsg}`;
            console.error(errorMsg);
            setLastError(errorMsg);
        } finally {
            inFlightPlayRef.current = null;
        }

    }, [fetchTts, prefetchSingle, speed, onFinish, sentences, sentencesSpoken, readingLanguage, prewarmPromiseRef]);

    useEffect(() => {
        if (speed > maxSpeedUsedRef.current) maxSpeedUsedRef.current = speed;
        if (audioRef.current) {
            audioRef.current.playbackRate = speed;
        }
    }, [speed]);

    useEffect(() => {
        return () => stop();
    }, [stop]);

    // Auto-start playback on mount
    useEffect(() => {
        if (sentences.length > 0 && isStoppedRef.current) {
            runIdRef.current += 1;
            isStoppedRef.current = false;
            setLastError(null);
            abortRef.current = new AbortController();
            playIndex(0, runIdRef.current).catch((e: unknown) => {
                if (isStoppedRef.current || runIdRef.current !== runIdRef.current) return;
                setPlaybackState("error");
                setLastError(e instanceof Error ? e.message : String(e));
            });
        }
    }, [sentences.length, playIndex]);

    const togglePlay = () => {
        console.log("[PlayLearn] togglePlay clicked, text length =", effectiveContent.length);
        if (playbackState === 'playing') {
            const a = audioRef.current;
            if (a) {
                try {
                    a.pause();
                } catch (e) {
                    console.debug("[PlayLearn] Ignored extension channel error on pause toggle", e);
                }
                setPlaybackState("paused");
            }
        } else if (playbackState === 'paused') {
            // Resume: audio element still has the current sentence loaded
            const a = audioRef.current;
            if (a?.src) {
                a.play().catch((e: unknown) => {
                    // Resume failed — restart from current position
                    runIdRef.current += 1;
                    isStoppedRef.current = false;
                    setLastError(null);
                    abortRef.current = new AbortController();
                    const startIdx = currentSentenceIdx >= 0 ? currentSentenceIdx : 0;
                    playIndex(startIdx, runIdRef.current).catch((err: unknown) => {
                        setPlaybackState("error");
                        setLastError(err instanceof Error ? err.message : String(err));
                    });
                    const errName = e instanceof Error ? e.name : "Error";
                    const errMsg = e instanceof Error ? e.message : String(e);
                    console.error("[PlayLearn] Resume rejected, restarting from idx:", currentSentenceIdx, errName, errMsg);
                });
            } else {
                // No src — restart from current index
                runIdRef.current += 1;
                isStoppedRef.current = false;
                setLastError(null);
                abortRef.current = new AbortController();
                const startIdx = currentSentenceIdx >= 0 ? currentSentenceIdx : 0;
                playIndex(startIdx, runIdRef.current).catch((e: unknown) => {
                    setPlaybackState("error");
                    setLastError(e instanceof Error ? e.message : String(e));
                });
            }
        } else {
            // idle, completed, or error — start/restart from beginning or current position
            runIdRef.current += 1;
            isStoppedRef.current = false;
            setLastError(null);
            abortRef.current = new AbortController();
            const startIdx = playbackState === 'error' && currentSentenceIdx >= 0 ? currentSentenceIdx : 0;
            playIndex(startIdx, runIdRef.current).catch((e: unknown) => {
                setPlaybackState("error");
                setLastError(e instanceof Error ? e.message : String(e));
            });
        }
    };

    const handleSeek = (newIdx: number) => {
        // Immediately stop current audio so old sentence doesn't keep playing
        try { audioRef.current?.pause(); } catch { /* ignore */ }
        replayCountRef.current += 1;
        const wasPlaying = playbackState === 'playing' || playbackState === 'loading' || playbackState === 'paused';
        runIdRef.current += 1;
        isStoppedRef.current = false;
        abortRef.current?.abort();
        abortRef.current = new AbortController();
        setLastError(null);
        setCurrentSentenceIdx(newIdx);

        if (wasPlaying) {
            playIndex(newIdx, runIdRef.current).catch(e => {
                setPlaybackState("error");
                const errName = e instanceof Error ? e.name : "Error";
                const errMsg = e instanceof Error ? e.message : String(e);
                setLastError(`seek play() rejected: ${errName} ${errMsg}`);
            });
        }
    };

    const handleBack = () => {
        stop();
        onBack();
    };


    const [isScrolled, setIsScrolled] = useState(false);
    const [theme, setTheme] = useState<'night' | 'light' | 'sepia' | 'forest'>('sepia');
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);

    useEffect(() => {
        const storedTheme = (localStorage.getItem('playlearn_theme') as string) || 'sepia';
        setTheme(storedTheme as 'night' | 'light' | 'sepia' | 'forest');
        if (storedTheme !== 'night') {
            document.documentElement.setAttribute('data-theme', storedTheme || 'sepia');
        } else {
            document.documentElement.removeAttribute('data-theme');
        }

        const handleScroll = () => {
            setIsScrolled(window.scrollY > 20);
        };
        window.addEventListener('scroll', handleScroll, { passive: true });
        return () => window.removeEventListener('scroll', handleScroll);
    }, []);

    const handleSetTheme = (newTheme: 'night' | 'light' | 'sepia' | 'forest') => {
        setTheme(newTheme);
        localStorage.setItem('playlearn_theme', newTheme);
        if (newTheme !== 'night') {
            document.documentElement.setAttribute('data-theme', newTheme);
        } else {
            document.documentElement.removeAttribute('data-theme');
        }
    };

    const handleSeekClick = (e: React.MouseEvent<HTMLDivElement>) => {
        const bar = e.currentTarget;
        const pct = e.nativeEvent.offsetX / bar.offsetWidth;
        const idx = Math.round(pct * (sentences.length - 1));
        handleSeek(Math.max(0, Math.min(idx, sentences.length - 1)));
    };

    const overallProgressPct = sentences.length > 1
        ? (Math.max(0, currentSentenceIdx) / (sentences.length - 1)) * 100
        : 0;

    // ── Shared UI fragments ───────────────────────────────────────
    const progressBar = (
        <div className="reader-progress-bar">
            <div
                className="reader-progress-fill"
                style={{ '--reader-progress-width': `${overallProgressPct}%` } as React.CSSProperties}
            />
        </div>
    );

    const topBar = (
        <nav className={`reader-topbar ${isScrolled ? 'scrolled' : ''}`}>
            <button className="reader-back-btn" onClick={handleBack}>
                <ArrowLeft size={16} /> Back to Start
            </button>
            <div className="reader-topbar-right">
                {hasPdf && (
                    <button
                        className={`pdf-toggle-btn ${showPdf ? 'active' : ''}`}
                        onClick={() => setShowPdf(v => !v)}
                        aria-label="Toggle PDF view"
                        title={showPdf ? 'Hide PDF' : 'Show PDF'}
                    >
                        📄 {showPdf ? 'Hide PDF' : 'Show PDF'}
                    </button>
                )}
                <div className="theme-dots">
                    <div className={`tdot tdot-night ${theme === 'night' ? 'active' : ''}`} onClick={() => handleSetTheme('night')} data-tip="Night" />
                    <div className={`tdot tdot-light ${theme === 'light' ? 'active' : ''}`} onClick={() => handleSetTheme('light')} data-tip="Light" />
                    <div className={`tdot tdot-sepia ${theme === 'sepia' ? 'active' : ''}`} onClick={() => handleSetTheme('sepia')} data-tip="Sepia" />
                    <div className={`tdot tdot-forest ${theme === 'forest' ? 'active' : ''}`} onClick={() => handleSetTheme('forest')} data-tip="Forest" />
                </div>
            </div>
        </nav>
    );

    const sentencesPanel = (
        <div className="reader-content" data-has-active={currentSentenceIdx >= 0}>
            <div className="sentences-container">
                {sentences.map((sentence, idx) => {
                    const isHighlighted = idx === currentSentenceIdx;
                    const words = sentence.split(/(\s+)/);
                    const wordTokens = words.filter(w => w.trim().length > 0);
                    const totalSyllables = wordTokens.reduce((sum, w) => sum + estimateSyllables(w), 0) || 1;

                    let cumSyllables = 0;
                    const wordThresholds = wordTokens.map(w => {
                        cumSyllables += estimateSyllables(w);
                        return cumSyllables / totalSyllables;
                    });

                    let activeWordIdx = -1;
                    if (isHighlighted) {
                        const found = wordThresholds.findIndex(t => t > sentenceProgress);
                        activeWordIdx = found === -1 ? wordTokens.length - 1 : found;
                    }
                    let currentWordCount = 0;

                    const wordElements = words.map((chunk, chunkIdx) => {
                        if (chunk.trim().length === 0) return <span key={chunkIdx}>{chunk}</span>;
                        const isWordActive = isHighlighted && currentWordCount === activeWordIdx;
                        const isWordPast = (isHighlighted && currentWordCount < activeWordIdx) || (idx < currentSentenceIdx);
                        let wordClass = 'word';
                        if (isWordActive) wordClass += ' current';
                        else if (isWordPast) wordClass += ' spoken';
                        currentWordCount++;
                        return <span key={chunkIdx} className={wordClass}>{chunk}</span>;
                    });

                    return (
                        <div
                            key={idx}
                            ref={(el) => { sentenceRefs.current[idx] = el; }}
                            className={`sentence ${isHighlighted ? 'active' : ''}`}
                            onClick={() => handleSeek(idx)}
                            role="button"
                            tabIndex={0}
                            aria-label={`Play sentence ${idx + 1}`}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSeek(idx); }
                            }}
                        >
                            {wordElements}
                        </div>
                    );
                })}
            </div>
            {lastError && <div className="reader-error">Error: {lastError}</div>}
        </div>
    );

    const playerBar = (
        <div className="player">
            <button className="p-btn" onClick={() => handleSeek(Math.max(0, currentSentenceIdx - 1))} disabled={currentSentenceIdx <= 0} aria-label="Previous sentence">
                <SkipBack size={16} />
            </button>
            <button className="p-play" onClick={togglePlay} aria-label="Play or Pause">
                {playbackState === 'playing' ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="play-icon-offset" />}
            </button>
            <button className="p-btn" onClick={() => handleSeek(Math.min(sentences.length - 1, currentSentenceIdx + 1))} disabled={currentSentenceIdx >= sentences.length - 1} aria-label="Next sentence">
                <SkipForward size={16} />
            </button>
            <div className="p-divider" />
            <div className="p-speed" onClick={handleSpeedToggle} aria-label="Toggle Speed">{speed}×</div>
            <div className="p-divider" />
            <div className="p-voice" onClick={() => setIsDropdownOpen(!isDropdownOpen)}>
                <div className={`p-wave ${playbackState === 'playing' ? 'playing' : ''}`}>
                    <div className="pw" /><div className="pw" /><div className="pw" /><div className="pw" />
                </div>
                {findVoice(voiceUI)?.name ?? voiceUI}
                <div className={`p-voice-dropdown ${isDropdownOpen ? 'open' : ''}`}>
                    {voiceOptions.map(v => (
                        <div key={v.id} className={`p-vopt ${voiceUI === v.id ? 'sel' : ''}`} onClick={(e) => { e.stopPropagation(); handleVoiceChange(v.id); setIsDropdownOpen(false); }}>
                            {v.name}
                        </div>
                    ))}
                </div>
            </div>
            <div className="p-divider p-divider--mr" />
            <div className="p-progress" onClick={handleSeekClick}>
                <div className="p-fill" style={{ '--p-fill-width': `${overallProgressPct}%` } as React.CSSProperties} />
            </div>
        </div>
    );

    // ── SPLIT LAYOUT (PDF present) ────────────────────────────────
    if (hasPdf) {
        return (
            <div className="reader-page reader-page--split">
                <div className="ambient"><div className="glow-1" /><div className="glow-2" /></div>
                {progressBar}
                {topBar}
                <div className="reader-split-body">
                    {/* PDF pane */}
                    <div className={`pdf-pane ${showPdf ? 'pdf-pane--visible' : 'pdf-pane--hidden'}`}>
                        <PdfPanel pdfFile={pdfFile!} currentPage={currentPage} />
                    </div>
                    {/* Text + player pane */}
                    <div className="reader-text-pane">
                        {sentencesPanel}
                        {playerBar}
                    </div>
                </div>
            </div>
        );
    }

    // ── STANDARD LAYOUT (no PDF) ──────────────────────────────────
    return (
        <div className="reader-page">
            <div className="ambient"><div className="glow-1" /><div className="glow-2" /></div>
            {progressBar}
            {topBar}
            {sentencesPanel}
            {playerBar}
        </div>
    );
}

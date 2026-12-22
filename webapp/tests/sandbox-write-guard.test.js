import { Font } from '../js/babelfont-model';
import {
    closeRustDoc,
    copyRustDoc,
    createRustDocRootView,
    enterSandboxWriteGuard,
    getRustDocBackend,
    isSandboxWriteGuardActive,
    openRustDoc,
    withSandboxWriteGuard,
    withSandboxWriteGuardSync
} from '../js/rust-doc-store';
import { RustYrsDoc } from '../js/rust-yrs';

function makeTestFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        names: { family_name: { dflt: 'GuardTest' } },
        glyphs: [
            {
                name: 'a',
                production_name: null,
                category: 'Base',
                codepoints: [97],
                exported: true,
                layers: [
                    {
                        id: 'L1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Rust sandbox write guard', () => {
    test('blocks direct live Font, raw WASM doc, close, publish, and Yrs mutations while allowing sandbox copy and child clones', async () => {
        const liveHandle = openRustDoc(makeTestFontData());
        const liveFont = new Font(liveHandle);
        const workHandle = copyRustDoc(liveHandle);
        const workFont = new Font(workHandle);
        workFont._trackChanges = false;
        const yrsDoc = new RustYrsDoc();
        const backend = getRustDocBackend();

        expect(isSandboxWriteGuardActive()).toBe(false);

        const release = enterSandboxWriteGuard(workHandle);
        try {
            expect(isSandboxWriteGuardActive()).toBe(true);

            // 1. Live Font model mutation must throw from Rust.
            expect(() => {
                liveFont.findGlyph('a').drawings[0].width = 999;
            }).toThrow(/sandbox write guard/i);
            expect(liveFont.findGlyph('a').drawings[0].width).toBe(500);

            // 2. Raw RustDocRootView / WASM doc_set_path_json on live handle must fail.
            const liveView = createRustDocRootView(liveHandle);
            expect(() => {
                liveView.upm = 2000;
            }).toThrow(/sandbox write guard/i);
            expect(liveView.upm).toBe(1000);

            // 3. Attempting to close the live handle must be rejected without removing it.
            expect(closeRustDoc(liveHandle)).toBe(false);
            expect(backend.doc_close(liveHandle)).toBe(false);
            expect(liveFont.findGlyph('a').drawings[0].width).toBe(500);

            // 4. Attempting to hijack SHARED_ACTIVE_FONT must throw.
            expect(() => {
                backend.doc_publish_shared_active_font(workHandle, false);
            }).toThrow(/sandbox write guard/i);

            // 5. Attempting to mutate YrsDoc directly must throw.
            expect(() => {
                yrsDoc.transact(() => {
                    yrsDoc.getMap('font').set('upm', 2000);
                });
            }).toThrow(/sandbox write guard/i);

            // 6. Guessing or passing wrong tokens to unlock must fail.
            expect(() => {
                backend.doc_exit_sandbox_write_guard('wrong-token');
            }).toThrow(/Invalid sandbox write guard token/i);
            expect(isSandboxWriteGuardActive()).toBe(true);

            // 7. Mutating the sandbox work copy succeeds and never touches liveFont.
            workFont.findGlyph('a').drawings[0].width = 640;
            expect(workFont.findGlyph('a').drawings[0].width).toBe(640);
            expect(liveFont.findGlyph('a').drawings[0].width).toBe(500);

            // 8. Child copy (`font.copy()`) inside the sandbox is writable and closeable.
            const trial = workFont.copy();
            trial.findGlyph('a').drawings[0].width = 720;
            expect(trial.findGlyph('a').drawings[0].width).toBe(720);
            expect(workFont.findGlyph('a').drawings[0].width).toBe(640);
            trial.close();
        } finally {
            release();
        }

        expect(isSandboxWriteGuardActive()).toBe(false);

        // After releasing the guard, liveFont is writable again.
        liveFont.findGlyph('a').drawings[0].width = 550;
        expect(liveFont.findGlyph('a').drawings[0].width).toBe(550);

        workFont.close();
        liveFont.close();
        yrsDoc.destroy();
    });

    test('withSandboxWriteGuard always releases guard even if callback throws', async () => {
        const liveHandle = openRustDoc(makeTestFontData());
        const workHandle = copyRustDoc(liveHandle);
        try {
            await expect(
                withSandboxWriteGuard(workHandle, async () => {
                    expect(isSandboxWriteGuardActive()).toBe(true);
                    throw new Error('boom');
                })
            ).rejects.toThrow('boom');
            expect(isSandboxWriteGuardActive()).toBe(false);
        } finally {
            closeRustDoc(workHandle);
            closeRustDoc(liveHandle);
        }
    });

    test('withSandboxWriteGuardSync locks live handle only for synchronous execution and always releases on throw', () => {
        const liveHandle = openRustDoc(makeTestFontData());
        const workHandle = copyRustDoc(liveHandle);
        try {
            const res = withSandboxWriteGuardSync(workHandle, () => {
                expect(isSandboxWriteGuardActive()).toBe(true);
                expect(() => {
                    createRustDocRootView(
                        liveHandle
                    ).glyphs[0].layers[0].width = 999;
                }).toThrow(/sandbox write guard/i);
                createRustDocRootView(workHandle).glyphs[0].layers[0].width =
                    720;
                return 'ok';
            });
            expect(res).toBe('ok');
            expect(isSandboxWriteGuardActive()).toBe(false);
            expect(
                createRustDocRootView(workHandle).glyphs[0].layers[0].width
            ).toBe(720);

            expect(() =>
                withSandboxWriteGuardSync(workHandle, () => {
                    expect(isSandboxWriteGuardActive()).toBe(true);
                    throw new Error('sync boom');
                })
            ).toThrow('sync boom');
            expect(isSandboxWriteGuardActive()).toBe(false);
        } finally {
            closeRustDoc(workHandle);
            closeRustDoc(liveHandle);
        }
    });
});

/**
 * Matplotlib Plot Handler
 * Intercepts matplotlib plots and displays them in a centered modal overlay
 *
 * This prevents matplotlib canvases from breaking the page layout by appearing
 * inline in the console. Instead, plots are shown in a modal that can be easily
 * closed with ESC, clicking the X button, or clicking outside the plot.
 */

import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';

(function () {
    'use strict';

    let matplotlibModal: HTMLElement | null = null;
    let matplotlibModalBody: HTMLElement | null = null;
    let matplotlibModalCloseBtn: HTMLElement | null = null;
    let observer: MutationObserver | null = null;
    let escapeBinding: ModalEscapeBinding | null = null;

    // Track canvases we've already processed to avoid duplicates
    const processedCanvases = new WeakSet<HTMLElement>();

    /** For the log: the console would keep an element itself in memory. */
    function describeElement(element: Node): string {
        return element instanceof HTMLCanvasElement
            ? `CANVAS ${element.width}×${element.height}`
            : element.nodeName;
    }

    // Initialize modal elements when DOM is ready
    function initMatplotlibModal() {
        matplotlibModal = document.getElementById('matplotlib-modal');
        matplotlibModalBody = document.getElementById('matplotlib-modal-body');
        matplotlibModalCloseBtn = document.getElementById(
            'matplotlib-modal-close-btn'
        );

        if (
            !matplotlibModal ||
            !matplotlibModalBody ||
            !matplotlibModalCloseBtn
        ) {
            console.warn(
                '[MatplotlibHandler]',
                'Matplotlib modal elements not found in DOM'
            );
            return;
        }

        // Close button handler
        matplotlibModalCloseBtn.addEventListener('click', closePlotModal);

        // Close on background click
        matplotlibModal.addEventListener('click', function (event: MouseEvent) {
            if (event.target === matplotlibModal) {
                closePlotModal();
            }
        });

        // Set up MutationObserver to watch for matplotlib canvases
        setupCanvasObserver();

        console.log(
            '[MatplotlibHandler]',
            'Matplotlib plot handler initialized'
        );
    }

    function setupCanvasObserver() {
        // Disconnect existing observer if any
        if (observer) {
            observer.disconnect();
        }

        // Watch for matplotlib elements being added to the DOM
        // Pyodide matplotlib WebAgg backend creates a plain div with no id/class
        // appended to the end of body, containing the plot
        observer = new MutationObserver(function (mutations: MutationRecord[]) {
            mutations.forEach(function (mutation: MutationRecord) {
                mutation.addedNodes.forEach(function (node: Node) {
                    const elementNode =
                        node instanceof HTMLElement ? node : null;

                    // Check for matplotlib-figure custom elements (some backends)
                    if (node.nodeName === 'MATPLOTLIB-FIGURE') {
                        console.log(
                            '[MatplotlibHandler]',
                            '📊 Detected matplotlib-figure element:',
                            describeElement(node)
                        );
                        if (elementNode) {
                            handleMatplotlibFigure(elementNode);
                        }
                    }
                    // Check for regular canvas elements
                    else if (node.nodeName === 'CANVAS') {
                        if (node instanceof HTMLCanvasElement) {
                            handleNewCanvas(node);
                        }
                    }
                    // Check for DIVs added directly to body (WebAgg backend pattern)
                    else if (
                        node.nodeName === 'DIV' &&
                        node.parentNode === document.body
                    ) {
                        // WebAgg creates a div with no id/class containing the plot
                        // Skip if it's part of view controls or UI elements
                        if (
                            elementNode &&
                            !elementNode.id &&
                            !elementNode.className &&
                            !elementNode.closest(
                                '.view-title-bar, .glyph-overview-bar, .overview-size-control'
                            )
                        ) {
                            console.log(
                                '[MatplotlibHandler]',
                                '📊 Detected potential WebAgg plot div:',
                                `${elementNode.children.length} children`
                            );
                            handlePotentialWebAggDiv(elementNode);
                        }
                    }
                    // Check for divs or other containers with matplotlib content
                    else if (elementNode) {
                        // Check for matplotlib-figure elements in subtrees
                        const matplotlibFigures =
                            elementNode.querySelectorAll('matplotlib-figure');
                        if (matplotlibFigures.length > 0) {
                            console.log(
                                '[MatplotlibHandler]',
                                '📊 Found matplotlib-figure elements in subtree:',
                                matplotlibFigures.length
                            );
                        }
                        matplotlibFigures.forEach((figure: Element) =>
                            handleMatplotlibFigure(figure as HTMLElement)
                        );

                        // Check for canvases in added subtrees
                        const canvases = elementNode.querySelectorAll('canvas');
                        canvases.forEach((canvas) =>
                            handleNewCanvas(canvas as HTMLCanvasElement)
                        );
                    }
                });
            });
        });

        // Observe the body to catch matplotlib elements wherever they appear
        observer.observe(document.body, {
            childList: true,
            subtree: true
        });
    }

    function handleMatplotlibFigure(figureElement: HTMLElement) {
        // Skip if already processed
        if (processedCanvases.has(figureElement)) {
            return;
        }

        // Skip figures already in our modal
        if (figureElement.closest('#matplotlib-modal')) {
            return;
        }

        console.log(
            '[MatplotlibHandler]',
            'Processing matplotlib-figure element:',
            describeElement(figureElement)
        );
        processedCanvases.add(figureElement);

        // Small delay to ensure the figure is fully rendered
        setTimeout(() => {
            showPlotInModal(figureElement);
        }, 150);
    }

    function handlePotentialWebAggDiv(div: HTMLElement) {
        // Skip if already processed
        if (processedCanvases.has(div)) {
            return;
        }

        // Skip divs already in our modal
        if (div.closest('#matplotlib-modal')) {
            return;
        }

        // Skip divs in UI controls or view elements
        if (
            div.closest(
                '.view-title-bar, .glyph-overview-bar, .overview-size-control, .glyph-overview-container'
            )
        ) {
            return;
        }

        // Check if this div contains a canvas (WebAgg pattern)
        const canvases = div.querySelectorAll('canvas');
        if (canvases.length > 0) {
            console.log(
                '[MatplotlibHandler]',
                '📊 Confirmed WebAgg plot div with canvas:',
                `${canvases.length} canvases, first ${describeElement(canvases[0])}`
            );
            processedCanvases.add(div);

            // Small delay to ensure the plot is fully rendered
            setTimeout(() => {
                showPlotInModal(div);
            }, 150);
            return;
        }

        // Also check if it has typical matplotlib structure (buttons, canvas, etc.)
        if (div.children.length >= 2) {
            // WebAgg creates a div with multiple children (toolbar, canvas, etc.)
            console.log(
                '[MatplotlibHandler]',
                '📊 Potential WebAgg plot div with multiple children:',
                div.children.length
            );
            processedCanvases.add(div);

            setTimeout(() => {
                showPlotInModal(div);
            }, 150);
        }
    }

    function handleNewCanvas(canvas: HTMLCanvasElement) {
        // Check if this looks like a matplotlib canvas
        // Skip if already processed
        if (processedCanvases.has(canvas)) {
            return false;
        }

        // Skip canvases already in our modal
        if (canvas.closest('#matplotlib-modal')) {
            return false;
        }

        // Skip the glyph editor canvas
        if (canvas.closest('#glyph-canvas-container')) {
            return false;
        }

        // Skip glyph overview canvases
        if (canvas.closest('#glyph-overview-container')) {
            return false;
        }

        // Skip very small canvases (likely not plots)
        if (canvas.width < 100 || canvas.height < 100) {
            return false;
        }

        // WebAgg backend creates canvas elements inside the terminal.
        const parent = canvas.parentElement;
        const isInTerminal = canvas.closest('.terminal');

        // If it's in the terminal and looks like a plot, it's probably matplotlib
        if (isInTerminal && canvas.width >= 100 && canvas.height >= 100) {
            console.log(
                '[MatplotlibHandler]',
                '📊 Detected matplotlib WebAgg canvas in terminal:',
                describeElement(canvas)
            );
            processedCanvases.add(canvas);

            // Check if it has a parent container we should move instead
            if (
                parent &&
                parent !== document.body &&
                !parent.closest('.terminal-output')
            ) {
                // Move the parent container
                setTimeout(() => {
                    showPlotInModal(parent);
                }, 150);
            } else {
                setTimeout(() => {
                    showPlotInModal(canvas);
                }, 150);
            }
            return true;
        }

        // Check if canvas has some content drawn on it
        // Matplotlib canvases will have pixel data
        try {
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                return false;
            }

            // Check a small sample of pixels to see if anything is drawn
            const imageData = ctx.getImageData(
                0,
                0,
                Math.min(canvas.width, 10),
                Math.min(canvas.height, 10)
            );
            const hasContent = imageData.data.some((value, index) => {
                // Check alpha channel (every 4th byte)
                if (index % 4 === 3) {
                    return value > 0;
                }
                return false;
            });

            if (hasContent) {
                console.log(
                    '[MatplotlibHandler]',
                    '📊 Detected matplotlib canvas with content:',
                    describeElement(canvas)
                );
                processedCanvases.add(canvas);
                setTimeout(() => {
                    showPlotInModal(canvas);
                }, 150);
                return true;
            }
        } catch (e) {
            // If we can't read the canvas (e.g., CORS), assume it's not a plot
            console.warn('[MatplotlibHandler]', 'Could not analyze canvas:', e);
            return false;
        }

        return false;
    }

    function showPlotInModal(element: HTMLElement) {
        if (!matplotlibModalBody || !matplotlibModal) {
            console.warn(
                '[MatplotlibHandler]',
                'Modal not initialized, cannot show plot'
            );
            return;
        }

        // Clear any existing plot
        matplotlibModalBody.innerHTML = '';

        // Remove the element from its original location
        const parent = element.parentNode;
        if (parent) {
            element.remove();
        }

        // Add the element to the modal
        matplotlibModalBody.appendChild(element);

        // Show the modal
        matplotlibModal.classList.add('active');
        escapeBinding?.release();
        escapeBinding = bindModalEscape(closePlotModal, {
            isOpen: () => Boolean(matplotlibModal?.classList.contains('active'))
        });

        console.log('[MatplotlibHandler]', 'Plot displayed in modal overlay');
    }

    function closePlotModal() {
        if (!matplotlibModal) {
            return;
        }

        escapeBinding?.release();
        escapeBinding = null;

        // Hide the modal
        matplotlibModal.classList.remove('active');

        // Clear the plot after transition
        setTimeout(() => {
            if (matplotlibModalBody) {
                matplotlibModalBody.innerHTML = '';
            }
        }, 300);

        console.log('[MatplotlibHandler]', 'Plot modal closed');
    }

    // Global function to manually show a plot
    window.showMatplotlibPlot = function (element: HTMLElement) {
        if (element && element.nodeType === 1) {
            // Element node
            processedCanvases.add(element);
            showPlotInModal(element);
        } else {
            console.error(
                '[MatplotlibHandler]',
                'showMatplotlibPlot requires a DOM element'
            );
        }
    };

    // Global function to close plot modal
    window.closePlotModal = closePlotModal;

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initMatplotlibModal);
    } else {
        initMatplotlibModal();
    }
})();

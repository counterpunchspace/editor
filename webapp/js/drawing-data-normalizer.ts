// Copyright (C) 2025 Yanone
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

import { OutlineEditor } from './glyph-canvas/outline-editor';
import type { Babelfont } from './babelfont';
import { buildGlyphPathFromNodes } from './glyph-path-geometry';
import { Logger } from './logger';
import { getRustDocHandle } from './rust-doc-store';

const console = new Logger('DrawingDataNormalizer');

/**
 * Drawing Data Normalizer
 *
 * Transforms drawing data from multiple sources (Python drawing.to_dict() and
 * babelfont-rs interpolate_glyph JSON) into a unified format for GlyphCanvas rendering.
 *
 * This ensures both editable Python drawings and read-only interpolated drawings
 * can be displayed using the same rendering code.
 */

export class DrawingDataNormalizer {
    /**
     * Normalize drawing data from any source
     *
     * @param {Object} drawingData - Drawing data from either Python or babelfont-rs
     * @param {boolean} isInterpolated - Whether this is interpolated data (optional, defaults to false)
     * @returns {Object} Normalized drawing data with isInterpolated flag
     */
    static normalize(drawingData: any, isInterpolated: boolean = false) {
        if (!drawingData) {
            return null;
        }

        if (getRustDocHandle(drawingData) !== null) {
            drawingData = JSON.parse(JSON.stringify(drawingData));
        } else if (getRustDocHandle(drawingData.shapes) !== null) {
            drawingData = {
                ...drawingData,
                shapes: JSON.parse(JSON.stringify(drawingData.shapes))
            };
        }

        const rawAnchors =
            getRustDocHandle(drawingData.anchors) !== null
                ? JSON.parse(JSON.stringify(drawingData.anchors))
                : drawingData.anchors || [];
        const rawGuides =
            getRustDocHandle(drawingData.guides) !== null
                ? JSON.parse(JSON.stringify(drawingData.guides))
                : drawingData.guides || [];
        const rawFormatSpecific =
            getRustDocHandle(drawingData.format_specific) !== null
                ? JSON.parse(JSON.stringify(drawingData.format_specific))
                : drawingData.format_specific || {};

        // Both Python and Rust now return identical structure with nested component layerData
        const normalized = {
            ...drawingData,
            shapes: this.normalizeShapes(
                drawingData.shapes || [],
                isInterpolated
            ),
            anchors: this.normalizeAnchors(rawAnchors),
            guides: rawGuides,
            format_specific: rawFormatSpecific,
            _verticalMetrics: drawingData._verticalMetrics || null,
            // Add metadata flag for rendering
            isInterpolated
        };

        return normalized;
    }

    /**
     * Normalize shapes array (Paths and Components)
     *
     * @param {Array} shapes - Array of shape objects
     * @param {boolean} isInterpolated - Whether this is interpolated data
     * @returns {Array} Normalized shapes array
     */
    static normalizeShapes(shapes: any[], isInterpolated: boolean): any[] {
        if (getRustDocHandle(shapes) !== null) {
            shapes = JSON.parse(JSON.stringify(shapes));
        }
        return shapes.map((shape, shapeIndex) => {
            if (getRustDocHandle(shape) !== null) {
                shape = JSON.parse(JSON.stringify(shape));
            }
            if ('nodes' in shape) {
                if (!Array.isArray(shape.nodes)) {
                    throw new TypeError(
                        `Path shape nodes must be an array before drawing data normalization (shape ${shapeIndex}).`
                    );
                }

                const nodes =
                    getRustDocHandle(shape.nodes) !== null
                        ? JSON.parse(JSON.stringify(shape.nodes))
                        : shape.nodes;

                return {
                    ...shape,
                    nodes,
                    isInterpolated: isInterpolated
                };
            } else if ('reference' in shape) {
                const transform =
                    getRustDocHandle(shape.transform) !== null
                        ? JSON.parse(JSON.stringify(shape.transform))
                        : shape.transform || [1, 0, 0, 1, 0, 0];
                return {
                    ...shape,
                    reference: shape.reference,
                    transform,
                    // Recursively normalize nested component drawing data
                    // Component layerData comes with the same isInterpolated flag as parent
                    layerData: shape.layerData
                        ? this.normalize(shape.layerData, isInterpolated)
                        : null,
                    isInterpolated: isInterpolated
                };
            }
            return shape;
        });
    }

    /**
     * Normalize anchors array
     *
     * @param {Array} anchors - Array of anchor objects
     * @returns {Array} Normalized anchors array
     */
    static normalizeAnchors(anchors: any[]): any[] {
        return anchors.map((anchor) => ({
            ...anchor,
            name: anchor.name ?? '',
            x: anchor.x ?? 0,
            y: anchor.y ?? 0
        }));
    }

    /**
     * Restore exact drawing via Rust
     */
    static async restoreExactDrawing(outlineEditor: OutlineEditor) {
        await outlineEditor.fetchDrawingData();
    }

    /**
     * Build a canvas path from a nodes array.
     * Standalone utility function extracted from Renderer.buildPathFromNodes.
     *
     * @param nodes - Array of Babelfont.Node objects
     * @param target - Canvas context or Path2D to draw to
     * @returns The start index for use in drawing direction arrows, or -1 if empty
     */
    static buildPathFromNodes(
        nodes: Babelfont.Node[],
        target: CanvasRenderingContext2D | Path2D
    ): number {
        return buildGlyphPathFromNodes(nodes, target);
    }
}

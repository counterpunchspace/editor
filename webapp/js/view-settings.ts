// View Settings Configuration
// This file contains all configurable settings for view shortcuts and resizing behavior

const viewShortcut = (
    key: string,
    secondaryBehavior: 'topRowStages' | 'expandToTarget'
) => ({
    key,
    modifiers: { cmd: true, shift: true },
    displayModifiers: ['⌘', '⇧'],
    secondaryBehavior
});

const VIEW_SETTINGS = {
    // Keyboard shortcuts for each view
    shortcuts: {
        'view-editor': viewShortcut('e', 'topRowStages'), // small → larger → max
        'view-fontinfo': viewShortcut('i', 'topRowStages'),
        'view-overview': viewShortcut('o', 'topRowStages'),
        'view-scripts': viewShortcut('y', 'expandToTarget'),
        'view-console': viewShortcut('k', 'expandToTarget'),
        'view-assistant': viewShortcut('a', 'expandToTarget'),
        'view-history': viewShortcut('h', 'expandToTarget')
    },

    // Thresholds and targets for auto-expansion on view activation
    // All values are fractions of container width/height
    activation: {
        // Minimum widths enforced when activating a view that is smaller
        // (keyboard shortcut or click on a collapsed title bar)
        minimumWidths: {
            topRow: 400,
            bottomRow: 300
        },
        // Secondary views (bottom row) - expand if smaller than threshold
        secondary: {
            heightThreshold: 0.1, // If height < 10% of container
            heightTarget: 0.33, // Expand to 33% height
            widthTarget: 0.33 // Expand to 33% width on secondary activation
        },
        // Font info view - expand by width
        fontinfo: {
            widthThreshold: 0.25, // If width < 25% of top row
            widthTargetSingleOpen: 0.35, // Expand to 35% when only one of fontinfo/overview is open
            widthTargetBothOpen: 0.25, // Expand to 25% when both fontinfo and overview are open
            widthTargetSecondary: 0.5, // Larger stage: 50% of container width
            maxWidth: 0.5 // Opening/maximize never exceeds half the window
        },
        // Editor view (primary)
        editor: {
            widthThreshold: 0.5, // If width < 50% of top row
            heightThreshold: 0.5, // If height < 50% of container
            widthTarget: 0.5, // Expand to 50% width
            heightTarget: 0.5 // Expand to 50% height
        }
    },

    // Resize behavior when shortcut is pressed again while view is focused (secondary shortcut)
    // Only applies to views with hasSecondaryResize: true
    resize: {
        'view-editor': { width: 0.95, height: 0.95 }, // maximize on secondary shortcut
        'view-fontinfo': { width: 0.33, height: 0.7 },
        'view-overview': { width: 0.33, height: 0.7 },
        'view-assistant': { width: 0.33, height: 0.5 },
        'view-scripts': { width: 0.33, height: 0.5 },
        'view-console': { width: 0.33, height: 0.5 },
        'view-history': { width: 0.33, height: 0.5 }
    },

    // Minimum sizes to prevent views from becoming too small (in pixels)
    minimumSizes: {
        width: 100,
        height: 100
    },

    // Animation settings for view resizing
    animation: {
        enabled: true,
        duration: 300, // milliseconds
        easing: 'ease-in-out'
    }
};

// Make available globally
window.VIEW_SETTINGS = VIEW_SETTINGS;

// Export for use in other modules
const commonJsModule = (globalThis as { module?: { exports?: unknown } })
    .module;
if (commonJsModule?.exports) {
    commonJsModule.exports = VIEW_SETTINGS;
}

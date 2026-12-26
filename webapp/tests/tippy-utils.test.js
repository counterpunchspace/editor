describe('tippy menu focus restore', () => {
    let addTippyBackdropSupport;
    let bindModalEscape;

    const createInstance = () => ({
        state: { isVisible: false },
        props: {},
        popper: document.createElement('div'),
        setProps(next) {
            this.props = { ...this.props, ...next };
        },
        hide() {
            this.state.isVisible = false;
            this.props.onHide?.(this);
        }
    });

    const show = (instance) => {
        instance.state.isVisible = true;
        instance.props.onShow?.(instance);
    };

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        ({ addTippyBackdropSupport } = require('../js/tippy-utils'));
        ({ bindModalEscape } = require('../js/ui/modal-escape'));
        window.restoreFocusedViewDomFocus = jest.fn();
    });

    afterEach(() => {
        delete window.restoreFocusedViewDomFocus;
        document.body.innerHTML = '';
    });

    it('restores the focused view after the last menu hides', async () => {
        const instance = createInstance();
        addTippyBackdropSupport(instance, document.createElement('div'));
        show(instance);
        instance.hide();
        await Promise.resolve();
        expect(window.restoreFocusedViewDomFocus).toHaveBeenCalledTimes(1);
    });

    it('does not restore while another registered menu remains open', async () => {
        const first = createInstance();
        const second = createInstance();
        addTippyBackdropSupport(first, document.createElement('div'));
        addTippyBackdropSupport(second, document.createElement('div'));
        show(first);
        show(second);
        first.hide();
        await Promise.resolve();
        expect(window.restoreFocusedViewDomFocus).not.toHaveBeenCalled();
        second.hide();
        await Promise.resolve();
        expect(window.restoreFocusedViewDomFocus).toHaveBeenCalledTimes(1);
    });

    it('does not restore while a modal escape binding is open', async () => {
        const instance = createInstance();
        addTippyBackdropSupport(instance, document.createElement('div'));
        const binding = bindModalEscape(() => {});
        show(instance);
        instance.hide();
        await Promise.resolve();
        expect(window.restoreFocusedViewDomFocus).not.toHaveBeenCalled();
        binding.release();
        await Promise.resolve();
        expect(window.restoreFocusedViewDomFocus).toHaveBeenCalled();
    });

    it('PM-6: cleans up visibleTippyStack, backdrop, activeClass, and click listener on destroy() while visible', async () => {
        const { hasVisibleTippyMenus } = require('../js/tippy-utils');
        const backdrop = document.createElement('div');
        const targetElement = document.createElement('button');
        const originalOnDestroy = jest.fn();
        const instance = createInstance();
        instance.props.onDestroy = originalOnDestroy;
        instance.hide = jest.fn(instance.hide.bind(instance));
        instance.destroy = function () {
            this.props.onDestroy?.(this);
        };

        addTippyBackdropSupport(instance, backdrop, {
            targetElement,
            activeClass: 'menu-open'
        });

        show(instance);
        expect(hasVisibleTippyMenus()).toBe(true);
        expect(backdrop.classList.contains('visible')).toBe(true);
        expect(targetElement.classList.contains('menu-open')).toBe(true);

        // Destroy while still visible without calling hide().
        instance.destroy();

        expect(hasVisibleTippyMenus()).toBe(false);
        expect(backdrop.classList.contains('visible')).toBe(false);
        expect(targetElement.classList.contains('menu-open')).toBe(false);
        expect(originalOnDestroy).toHaveBeenCalledWith(instance);

        // Backdrop click listener must have been removed.
        backdrop.click();
        expect(instance.hide).not.toHaveBeenCalled();

        await Promise.resolve();
        expect(window.restoreFocusedViewDomFocus).toHaveBeenCalledTimes(1);
    });
});

describe('pluginMenuSubmenuHtml', () => {
    it('wraps item rows without a nested plugin-menu shell', () => {
        const { pluginMenuSubmenuHtml } = require('../js/tippy-utils');
        const html = pluginMenuSubmenuHtml(
            '<div class="plugin-menu-item" data-action="one">One</div>'
        );
        expect(html).toContain('plugin-menu-chevron');
        expect(html).toContain('class="plugin-menu-submenu"');
        expect(html).toContain('data-action="one"');
        expect(html).not.toMatch(/class="plugin-menu"/);
    });
});

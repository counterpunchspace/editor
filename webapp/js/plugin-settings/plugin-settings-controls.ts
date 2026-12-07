/** Shared controls for plugin-declared settings. */

export interface SettingOption {
    value: string;
    label?: string;
    help?: string;
}

export interface PluginSetting {
    id: string;
    type: string;
    label?: string;
    help?: string;
    default?: string | number | boolean;
    min?: number;
    max?: number;
    step?: number;
    placeholder?: string;
    max_length?: number;
    options?: SettingOption[];
    actions?: Array<{ id: string; label: string }>;
    target?: string;
    regenerates?: boolean;
}

export interface SettingValueSource {
    get(id: string): unknown;
    set(id: string, value: unknown): void;
}

export function isPluginSetting(value: unknown): value is PluginSetting {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const setting = value as PluginSetting;
    const types = [
        'checkbox',
        'radio',
        'select',
        'number',
        'slider',
        'textfield',
        'color'
    ];
    return (
        typeof setting.id === 'string' &&
        types.includes(setting.type) &&
        (setting.type !== 'radio' && setting.type !== 'select'
            ? true
            : Array.isArray(setting.options))
    );
}

export function createPluginSettingControl(
    setting: PluginSetting,
    source: SettingValueSource,
    onAfterChange?: () => void
): HTMLElement {
    const current = source.get(setting.id);
    const value = current == null ? setting.default : current;
    const commit = (next: unknown) => {
        source.set(setting.id, next);
        onAfterChange?.();
    };
    const control =
        setting.type === 'select'
            ? selectControl(setting, String(value ?? ''), commit)
            : setting.type === 'radio'
              ? radioControl(setting, String(value ?? ''), commit)
              : inputControl(setting, value, commit);
    return labeled(setting, control);
}

function labeled(setting: PluginSetting, control: HTMLElement): HTMLElement {
    const container = document.createElement('div');
    container.className = `plugin-ui-${setting.type}`;
    const label = document.createElement('div');
    label.className = 'plugin-ui-label';
    label.textContent = setting.label || setting.id;
    container.appendChild(label);
    if (setting.help) {
        const help = document.createElement('p');
        help.className = 'plugin-setting-help';
        help.textContent = setting.help;
        container.appendChild(help);
    }
    container.appendChild(control);
    return container;
}

function inputControl(
    setting: PluginSetting,
    value: unknown,
    commit: (next: unknown) => void
): HTMLElement {
    const input = document.createElement('input');
    const type = setting.type;
    if (type === 'checkbox') {
        input.type = 'checkbox';
        input.className = 'plugin-ui-checkbox-input';
        input.checked = Boolean(value);
        input.addEventListener('change', () => commit(input.checked));
    } else if (type === 'slider' || type === 'number') {
        input.type = type === 'slider' ? 'range' : 'number';
        input.className = 'plugin-ui-value';
        if (setting.min != null) input.min = String(setting.min);
        if (setting.max != null) input.max = String(setting.max);
        if (setting.step != null) input.step = String(setting.step);
        input.value = String(Number(value ?? 0));
        input.addEventListener('change', () => commit(Number(input.value)));
    } else if (type === 'color') {
        input.type = 'color';
        input.className = 'plugin-ui-color-input';
        input.value = String(value || '#000000');
        input.addEventListener('input', () => commit(input.value));
    } else {
        input.type = 'text';
        input.className = 'plugin-ui-value';
        input.value = String(value ?? '');
        if (setting.placeholder) input.placeholder = setting.placeholder;
        if (setting.max_length) input.maxLength = setting.max_length;
        input.addEventListener('change', () => commit(input.value));
    }
    return input;
}

function selectControl(
    setting: PluginSetting,
    value: string,
    commit: (next: unknown) => void
): HTMLElement {
    const select = document.createElement('select');
    select.className = 'plugin-ui-value';
    for (const option of setting.options || []) {
        const item = document.createElement('option');
        item.value = option.value;
        item.textContent = option.label || option.value;
        item.selected = option.value === value;
        select.appendChild(item);
    }
    select.addEventListener('change', () => commit(select.value));
    return select;
}

let nextRadioGroupId = 0;

function radioControl(
    setting: PluginSetting,
    value: string,
    commit: (next: unknown) => void
): HTMLElement {
    const group = document.createElement('div');
    group.className = 'plugin-ui-radio-options';
    const groupName = `${setting.id}__${++nextRadioGroupId}`;
    for (const option of setting.options || []) {
        const label = document.createElement('label');
        label.className = 'plugin-ui-radio-label';
        const input = document.createElement('input');
        input.type = 'radio';
        input.className = 'plugin-ui-radio-input';
        input.name = groupName;
        input.value = option.value;
        input.checked = option.value === value;
        input.addEventListener('change', () => {
            if (input.checked) commit(option.value);
        });
        const text = document.createElement('span');
        text.textContent = option.label || option.value;
        label.append(input, text);
        if (option.help) {
            label.classList.add('has-help');
            const help = document.createElement('span');
            help.className = 'plugin-ui-radio-help';
            help.textContent = option.help;
            label.appendChild(help);
        }
        group.appendChild(label);
    }
    return group;
}

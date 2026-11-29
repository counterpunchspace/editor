// Explains what makes Counterpunch switch to a downloaded version. Opened
// from the update notices in Preferences and in the launcher.

import { openDialog } from './font-windows/dialogs';

export function showUpdateInfo(): void {
    openDialog({ title: 'How updates work' }).body.innerHTML = `
        <p><strong>Automatic updates on (default):</strong> Opening Counterpunch after closing every window — or reloading your last open window — updates automatically to the latest version. While font tabs or multiple windows are open, a new version downloads in the background and waits until you click <strong>Update</strong> or close the other windows. Newly opened tabs stay on the running version until then.</p>
        <p><strong>You click Update:</strong> All open Counterpunch windows move to the new version. A window with unsaved changes keeps them and offers a reload.</p>
        <p><strong>Automatic updates off:</strong> Counterpunch never updates automatically, even after closing all windows or restarting your browser. Use <strong>Check for updates</strong> in Preferences when you want to update manually.</p>`;
}

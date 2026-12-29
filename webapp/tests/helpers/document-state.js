const { FontDocumentState } = require('../../js/font-document-state');

/** The document state of a local font (`fresh`), and of one edited once. */
const freshState = () => new FontDocumentState(() => false);
function editedState() {
    const state = freshState();
    state.noteChange();
    return state;
}

module.exports = { freshState, editedState };

const { TYPES, TYPE_LABELS, validateFields } = require('../../../utils/template');
const { confirmSensitive } = require('../../../utils/confirm');
const { visibility, VISIBILITY, equal } = require('./versions');

function editField(item) {
  const key = item?.key || 'field_' + Date.now().toString(36);
  return {
    key, label: item?.label || '', type: item?.type || 'text', required: !!item?.required,
    filterable: !!item?.filterable, allowCustom: !!item?.allowCustom,
    visibility: item?.visibility || ['internal'], audience: visibility(item?.visibility || ['internal']),
    optionsText: (item?.options || []).join('\n'),
    min: item?.min ?? '', max: item?.max ?? '', default: item?.default ?? (item?.type === 'boolean' ? false : ''),
    systemInternal: ['supplier','receipt','internalNote'].includes(key)
  };
}
function fieldValue(editor, previous) {
  const value = {
    key: editor.key.trim(), label: editor.label.trim(), type: editor.type,
    required: !!editor.required, filterable: !!editor.filterable, visibility: editor.visibility
  };
  if (editor.type === 'select') {
    value.options = editor.optionsText.split('\n').map(v => v.trim()).filter(Boolean);
    if (editor.allowCustom || previous?.allowCustom !== undefined) value.allowCustom = !!editor.allowCustom;
  }
  if (editor.type === 'number') {
    for (const key of ['min','max']) if (String(editor[key]).trim() !== '') value[key] = Number(editor[key]);
  }
  if (editor.type !== 'image' && editor.default !== '' &&
      !(editor.type === 'boolean' && !editor.default && previous?.default === undefined)) {
    value.default = editor.type === 'number' ? Number(editor.default) : editor.default;
  } else if (previous?.default === '' && editor.type === previous.type) value.default = '';
  return value;
}

const methods = {
  onAddField() { if (this.data.draft?.fields.length < 50) this.openField(-1); },
  onEditField(e) { this.openField(Number(e.currentTarget.dataset.index)); },
  openField(index) {
    if (this.busy() || !this.data.draft) return;
    const field = index >= 0 ? this.data.draft.fields[index] : null;
    const editor = editField(field);
    this.originalEditor = editor;
    this.setData({ editor, editIndex: index, editorError: '', showKey: false });
  },
  onToggleKey() { this.setData({ showKey: !this.data.showKey }); },
  updateEditor(patch) {
    if (this.busy() || !this.data.editor) return;
    this.setData({ editor: { ...this.data.editor, ...patch }, editorError: '' });
    this.alert(this.data.dirty || !equal(this.originalEditor, this.data.editor));
  },
  onEditorInput(e) {
    const key = e.currentTarget.dataset.field;
    const patch = { [key]: e.detail.value };
    if (key === 'key') {
      patch.systemInternal = ['supplier','receipt','internalNote'].includes(e.detail.value.trim());
      if (patch.systemInternal) Object.assign(patch, { visibility: ['internal'], audience: '仅内部' });
    }
    this.updateEditor(patch);
  },
  onType(e) {
    const type = e.currentTarget.dataset.type;
    if (!TYPES.includes(type) || type === this.data.editor?.type) return;
    this.updateEditor({ type, default: type === 'boolean' ? false : '' });
  },
  onAudience(e) {
    if (this.data.editor.systemInternal) return;
    const choice = VISIBILITY[Number(e.currentTarget.dataset.index)];
    this.updateEditor({ visibility: choice.value, audience: choice.label });
  },
  async onCloseEditor() {
    if (!this.data.editor) return;
    if (!equal(this.data.editor,this.originalEditor) && !(await confirmSensitive({
      title: '放弃字段修改', content: '当前字段尚未应用到草稿。', confirmText: '放弃'
    })).confirmed) return;
    if (this.active()) { this.setData({ editor: null }); this.alert(this.data.dirty); }
  },
  onSaveField() {
    if (this.busy()) return;
    const { draft, editor, editIndex } = this.data;
    if (!editor) return;
    const field = fieldValue(editor,draft.fields[editIndex]);
    const fields = draft.fields.slice();
    if (editIndex < 0) fields.push(field);
    else fields[editIndex] = field;
    const error = validateFields(fields);
    if (error) return this.setData({ editorError: error, showKey: this.data.showKey || error.includes('标识') });
    this.setData({ editor: null });
    this.change({ ...draft,fields });
  },
  onMove(e) {
    if (this.busy()) return;
    const { draft } = this.data;
    const index = Number(e.currentTarget.dataset.index), target = index + Number(e.currentTarget.dataset.step);
    const fields = draft.fields.slice();
    if (target < 0 || target >= fields.length) return;
    [fields[index],fields[target]] = [fields[target],fields[index]];
    this.change({ ...draft,fields });
  },
  async onDelete() {
    const { draft, editIndex } = this.data;
    if (this.busy() || !draft.fields[editIndex]) return;
    if (draft.fields.length < 2) return this.setData({ editorError: '模板至少保留一个字段' });
    const answer = await confirmSensitive({
      title: '移除字段', content: '从草稿中移除「' + draft.fields[editIndex].label + '」，已入库设备仍保留原快照。', confirmText: '移除'
    });
    if (!answer.confirmed || !this.active() || this.busy() || this.data.editIndex !== editIndex) return;
    this.setData({ editor: null });
    this.change({ ...draft, fields: draft.fields.filter((_,i) => i !== editIndex) });
  }
};
const defaults = {
  editor: null, editIndex: -1, showKey: false, editorError: '',
  fieldTypes: TYPES.map(value => ({ value, label: TYPE_LABELS[value] })), audiences: VISIBILITY
};
module.exports = { methods, defaults, editField, fieldValue };

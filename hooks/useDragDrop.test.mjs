import assert from "node:assert/strict";
import test from "node:test";
import { hasDraggedText, isEditableDropTarget, readDraggedText } from "./useDragDrop.ts";

function drag(types, data = {}) {
  return {
    dataTransfer: {
      types,
      getData: (type) => data[type] ?? "",
    },
  };
}

test("a file drag is never treated as text", () => {
  // Chromium also puts text/plain on a file drag, which must not turn a dropped
  // screenshot into a filename pasted into the composer.
  assert.equal(hasDraggedText(drag(["Files", "text/plain"])), false);
  assert.equal(hasDraggedText(drag(["Files"])), false);
});

test("a selected-text drag is text", () => {
  assert.equal(hasDraggedText(drag(["text/plain"])), true);
  assert.equal(hasDraggedText(drag(["text/plain", "text/html"])), true);
  assert.equal(hasDraggedText(drag(["text/html"])), false);
});

test("editable targets keep their native insertion", () => {
  assert.equal(isEditableDropTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isEditableDropTarget({ tagName: "INPUT" }), true);
  assert.equal(isEditableDropTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isEditableDropTarget({ tagName: "DIV" }), false);
  assert.equal(isEditableDropTarget(null), false);
});

test("the payload is normalized to the composer's line endings", () => {
  assert.equal(readDraggedText(drag(["text/plain"], { "text/plain": "one\r\ntwo\r\n" })), "one\ntwo");
  assert.equal(readDraggedText(drag(["text/plain"], { "text/plain": "  keep the indent\n" })), "  keep the indent");
  assert.equal(readDraggedText(drag(["text/plain"])), "");
});

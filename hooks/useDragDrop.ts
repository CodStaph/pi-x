"use client";

import { useState, useCallback, useRef } from "react";

/** A drag payload the handlers only read, so the pure helpers stay testable. */
type DragEventLike = { dataTransfer: { types: readonly string[] } };

function draggedTypes(event: DragEventLike): string[] {
  return Array.from(event.dataTransfer.types);
}

export function hasDraggedFiles(event: DragEventLike): boolean {
  return draggedTypes(event).includes("Files");
}

/**
 * Plain text dragged out of a page, a terminal or another application. A file
 * drag from some sources also advertises `text/plain`, so files always win.
 */
export function hasDraggedText(event: DragEventLike): boolean {
  const types = draggedTypes(event);
  return !types.includes("Files") && types.includes("text/plain");
}

/**
 * A drop on an editable surface inserts itself, at the drop point and on the
 * native undo stack. Text drops must leave that alone; the browser's insertion
 * is better than re-implementing it.
 */
export function isEditableDropTarget(target: unknown): boolean {
  const element = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  if (!element || typeof element.tagName !== "string") return false;
  if (element.isContentEditable === true) return true;
  return element.tagName === "TEXTAREA" || element.tagName === "INPUT";
}

/**
 * The plain-text payload of a drop, normalized: a terminal or an editor drag
 * carries CRLF line endings and a trailing newline that would otherwise land
 * right before the next thing the user types.
 */
export function readDraggedText(event: { dataTransfer: { getData(type: string): string } }): string {
  const raw = event.dataTransfer.getData("text/plain") ?? "";
  return raw.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

/**
 * `onDrop` receives files (anywhere, including on top of the composer, which is
 * how image attachments arrive). `onDropText` receives dragged text dropped
 * outside an editable field — there the container has to take it, since a plain
 * text drag only reaches `drop` when `dragover` was cancelled.
 */
export function useDragDrop(onDrop: (files: File[]) => void, onDropText?: (text: string) => void) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [isTextDragOver, setIsTextDragOver] = useState(false);
  const fileCounterRef = useRef(0);
  const textCounterRef = useRef(0);
  const acceptsText = Boolean(onDropText);

  const reset = useCallback(() => {
    fileCounterRef.current = 0;
    textCounterRef.current = 0;
    setIsDragOver(false);
    setIsTextDragOver(false);
  }, []);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (hasDraggedFiles(e)) {
      e.preventDefault();
      fileCounterRef.current += 1;
      setIsDragOver(true);
      return;
    }
    if (acceptsText && hasDraggedText(e) && !isEditableDropTarget(e.target)) {
      // No drop overlay for text: cancelling `dragover` is only what makes the
      // browser dispatch `drop` at all, so mark the move and show a hint.
      e.preventDefault();
      textCounterRef.current += 1;
      setIsTextDragOver(true);
    }
  }, [acceptsText]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (hasDraggedFiles(e)) {
      e.preventDefault();
      return;
    }
    if (!acceptsText || !hasDraggedText(e)) return;
    // Over the composer or another field the browser positions its own caret.
    if (isEditableDropTarget(e.target)) return;
    e.preventDefault();
  }, [acceptsText]);

  const handleDragLeave = useCallback(() => {
    if (fileCounterRef.current > 0) {
      fileCounterRef.current -= 1;
      if (fileCounterRef.current === 0) setIsDragOver(false);
    }
    if (textCounterRef.current > 0) {
      textCounterRef.current -= 1;
      if (textCounterRef.current === 0) setIsTextDragOver(false);
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      e.preventDefault();
      reset();
      onDrop(files);
      return;
    }

    if (acceptsText && hasDraggedText(e)) {
      if (isEditableDropTarget(e.target)) {
        // The field inserts it natively; stepping in would eat the undo entry.
        reset();
        return;
      }
      e.preventDefault();
      reset();
      const text = readDraggedText(e);
      if (text) onDropText?.(text);
      return;
    }

    // A dropped link nothing handles would navigate the window away.
    e.preventDefault();
    reset();
  }, [acceptsText, onDrop, onDropText, reset]);

  return { isDragOver, isTextDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop };
}

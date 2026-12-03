"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { ColumnDef } from "@/lib/columns";
import type { MetafieldKey } from "@/types";

interface BulkToolbarProps {
  selectedCount: number;
  onClearSelection: () => void;
  onBulkApply: () => void;
  onCopyDown: (fields: MetafieldKey[]) => void;
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  /** Tags on the selected products, with how many have each. */
  selectedTags?: { tag: string; count: number }[];
  allTags?: string[];
  columns: ColumnDef[];
}

export function BulkToolbar({
  selectedCount,
  onClearSelection,
  onBulkApply,
  onCopyDown,
  onAddTag,
  onRemoveTag,
  selectedTags = [],
  allTags = [],
  columns,
}: BulkToolbarProps) {
  const [copyDownOpen, setCopyDownOpen] = useState(false);
  const [selectedFields, setSelectedFields] = useState<Set<MetafieldKey>>(
    new Set()
  );
  const [addTagOpen, setAddTagOpen] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [removeTagOpen, setRemoveTagOpen] = useState(false);
  const [removeFilter, setRemoveFilter] = useState("");

  if (selectedCount === 0) return null;

  const tagSuggestions = tagInput.trim()
    ? allTags
        .filter((t) => t.toLowerCase().includes(tagInput.toLowerCase()))
        .slice(0, 8)
    : [];

  const applyTag = (tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed) return;
    onAddTag(trimmed);
    setTagInput("");
    setAddTagOpen(false);
  };

  const toggleField = (key: MetafieldKey) => {
    setSelectedFields((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const handleApply = () => {
    onCopyDown([...selectedFields]);
    setSelectedFields(new Set());
    setCopyDownOpen(false);
  };

  const handleSelectAll = () => {
    setSelectedFields(new Set(columns.map((c) => c.key)));
  };

  // The bar is ink, so its buttons are `inverse` (offwhite on ink). `outline`
  // is ink on ink here: the buttons were present and invisible.
  return (
    <div className="flex items-center gap-3 border-b border-line bg-ink px-4 py-2 text-offwhite">
      <span className="text-meta uppercase tabular-nums">
        {selectedCount} product{selectedCount !== 1 ? "s" : ""} selected
      </span>
      <Button size="sm" variant="inverse" onClick={onBulkApply}>
        Bulk Apply Value
      </Button>
      <Popover open={addTagOpen} onOpenChange={setAddTagOpen}>
        <PopoverTrigger asChild>
          <Button size="sm" variant="inverse">
            Add Tag
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-64 p-3 space-y-2">
          <div>
            <p className="text-body">Add a tag</p>
            <p className="text-fine text-muted-foreground">
              Added to all {selectedCount} selected — existing tags are kept.
            </p>
          </div>
          <div className="flex gap-1">
            <Input
              autoFocus
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && tagInput.trim()) {
                  e.preventDefault();
                  applyTag(tagInput);
                }
              }}
              placeholder="Tag name..."
              className="h-7 text-fine"
            />
            <Button
              size="sm"
              className="h-7"
              disabled={!tagInput.trim()}
              onClick={() => applyTag(tagInput)}
            >
              Add
            </Button>
          </div>
          {tagSuggestions.length > 0 && (
            <div className="border text-fine divide-y max-h-32 overflow-auto">
              {tagSuggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="w-full text-left px-2 py-1 hover:bg-muted"
                  onClick={() => applyTag(s)}
                >
                  {s}
                </button>
              ))}
            </div>
          )}
        </PopoverContent>
      </Popover>
      <Popover
        open={removeTagOpen}
        onOpenChange={(o) => {
          setRemoveTagOpen(o);
          if (!o) setRemoveFilter("");
        }}
      >
        <PopoverTrigger asChild>
          <Button size="sm" variant="inverse">
            Remove Tag
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-64 p-3 space-y-2">
          <div>
            <p className="text-body">Remove a tag</p>
            <p className="text-fine text-muted-foreground">
              From every selected product that has it.
            </p>
          </div>
          <Input
            autoFocus
            value={removeFilter}
            onChange={(e) => setRemoveFilter(e.target.value)}
            placeholder="Filter tags..."
            className="h-7 text-fine"
          />
          <div className="border text-fine divide-y max-h-48 overflow-auto">
            {selectedTags
              .filter((t) => t.tag.toLowerCase().includes(removeFilter.trim().toLowerCase()))
              .map((t) => (
                <button
                  key={t.tag}
                  type="button"
                  className="flex w-full justify-between gap-2 px-2 py-1 text-left hover:bg-muted"
                  onClick={() => {
                    onRemoveTag(t.tag);
                    setRemoveFilter("");
                    setRemoveTagOpen(false);
                  }}
                >
                  <span className="truncate">{t.tag}</span>
                  <span className="tabular-nums text-muted-foreground">{t.count}</span>
                </button>
              ))}
            {!selectedTags.length && <p className="px-2 py-1 text-muted-foreground">No tags on the selection.</p>}
          </div>
        </PopoverContent>
      </Popover>
      <Popover open={copyDownOpen} onOpenChange={setCopyDownOpen}>
        <PopoverTrigger asChild>
          <Button size="sm" variant="inverse">
            Copy Down
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-56 p-0">
          <div className="px-3 py-2 border-b">
            <p className="text-body">Copy which fields?</p>
            <p className="text-fine text-muted-foreground">
              From first selected product to the rest
            </p>
          </div>
          <div className="max-h-[200px] overflow-auto p-2 space-y-1">
            {columns.map((col) => (
              <label
                key={col.key}
                className="flex items-center gap-2 px-1 py-1 text-body hover:bg-muted/50 cursor-pointer"
              >
                <Checkbox
                  checked={selectedFields.has(col.key)}
                  onCheckedChange={() => toggleField(col.key)}
                />
                {col.label}
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2 px-3 py-2 border-t">
            <Button
              size="sm"
              variant="ghost"
              className="text-fine"
              onClick={handleSelectAll}
            >
              Select All
            </Button>
            <Button
              size="sm"
              className="ml-auto"
              onClick={handleApply}
              disabled={selectedFields.size === 0}
            >
              Copy ({selectedFields.size})
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      <Button
        size="sm"
        variant="inverse"
        onClick={onClearSelection}
        className="ml-auto"
      >
        Clear Selection
      </Button>
    </div>
  );
}

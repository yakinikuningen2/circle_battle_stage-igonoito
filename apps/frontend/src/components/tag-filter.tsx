"use client";

import { useId, useState } from "react";
import { isSameNormalizedTag, type GalleryTagMatch } from "@/lib/gallery-filters";
import {
  getTechKind,
  normalizeTechGraphText,
  TECH_GROUPS,
  type TechKind,
} from "@/lib/tech-graph-model";

interface TagFilterProps {
  tags: string[];
  selectedTags: string[];
  onChange: (tags: string[]) => void;
  match: GalleryTagMatch;
  onMatchChange: (match: GalleryTagMatch) => void;
}

export function TagFilter({ tags, selectedTags, onChange, match, onMatchChange }: TagFilterProps) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const panelId = useId();
  const queryKey = normalizeTechGraphText(query);
  const groups: Record<TechKind, string[]> = { language: [], framework: [], tool: [], other: [] };
  for (const tag of tags) {
    const key = normalizeTechGraphText(tag);
    if (key.includes(queryKey)) groups[key === "netlify" ? "tool" : getTechKind(tag)].push(tag);
  }
  const isSelected = (tag: string) => selectedTags.some((name) => isSameNormalizedTag(tag, name));
  const remove = (tag: string) =>
    onChange(selectedTags.filter((name) => !isSameNormalizedTag(tag, name)));

  return (
    <div className="gallery-tag-filter">
      <div className="gallery-tag-bar">
        <button
          type="button"
          className="gallery-tag-toggle"
          aria-controls={panelId}
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
            if (expanded) setQuery("");
          }}
        >
          タグで絞る <span aria-hidden="true">{expanded ? "⌃" : "⌄"}</span>
        </button>
        {selectedTags.length > 0 && (
          <div className="gallery-tag-picked" role="group" aria-label="選択中の技術">
            {selectedTags.map((tag) => (
              <button
                type="button"
                className="gallery-tag-chip"
                aria-label={tag + "の絞り込みを解除"}
                onClick={() => remove(tag)}
                key={tag}
              >
                {tag} <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="gallery-tag-panel" id={panelId} hidden={!expanded}>
        <div className="gallery-tag-tools">
          <label>
            <span className="sr-only">技術タグ名を検索</span>
            <input
              type="search"
              placeholder="タグを検索"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {selectedTags.length >= 2 && (
            <div className="gallery-tag-mode" role="group" aria-label="複数タグの条件">
              <button
                type="button"
                aria-pressed={match === "all"}
                onClick={() => onMatchChange("all")}
              >
                すべて含む
              </button>
              <button
                type="button"
                aria-pressed={match === "any"}
                onClick={() => onMatchChange("any")}
              >
                いずれかを含む
              </button>
            </div>
          )}
        </div>
        {(Object.keys(TECH_GROUPS) as TechKind[]).map((kind) =>
          groups[kind].length ? (
            <fieldset className="gallery-tag-group" key={kind}>
              <legend>{TECH_GROUPS[kind]}</legend>
              <div>
                {groups[kind].map((tag) => {
                  const selected = isSelected(tag);
                  return (
                    <button
                      type="button"
                      className="gallery-tag-chip"
                      aria-pressed={selected}
                      onClick={() => (selected ? remove(tag) : onChange([...selectedTags, tag]))}
                      key={tag}
                    >
                      {tag} <span aria-hidden="true">{selected ? "✓" : "+"}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ) : null,
        )}
        {!Object.values(groups).some((group) => group.length) && (
          <p role="status">この名前のタグはありません。</p>
        )}
        {selectedTags.length > 0 && (
          <button type="button" className="gallery-tag-clear" onClick={() => onChange([])}>
            選択したタグを解除
          </button>
        )}
      </div>
    </div>
  );
}

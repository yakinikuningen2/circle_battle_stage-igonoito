interface TagFilterProps {
  tags: string[];
  selectedTag: string;
  onChange: (tag: string) => void;
}

export function TagFilter({ tags, selectedTag, onChange }: TagFilterProps) {
  return (
    <div className="gallery-tag-filter">
      <label htmlFor="gallery-tag">技術タグ</label>
      <select
        id="gallery-tag"
        value={selectedTag}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">すべてのタグ</option>
        {tags.map((tag) => (
          <option key={tag} value={tag}>
            {tag}
          </option>
        ))}
      </select>
    </div>
  );
}

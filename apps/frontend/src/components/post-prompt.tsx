import { levels, type Prompt } from "@logeek/shared";

export function PostPrompt({ prompt }: { prompt: Prompt }) {
  return (
    <p className="post-prompt">
      <strong>🎲 制作のお題（{levels[prompt.level]}）</strong>
      <br />
      {prompt.theme} × {prompt.format} × {prompt.rule}
    </p>
  );
}

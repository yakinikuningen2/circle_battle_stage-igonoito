import type { PostResponse } from "@logeek/shared";
import { demoPosts } from "./demo-posts";

export type GalleryPost = Omit<PostResponse, "author"> & {
  author: { id: string; name: string; bio: string };
  description: string;
  likes: number;
  comments: number;
};

const authors = [
  { id: "sora", name: "そら", bio: "Webアプリを中心に制作しています。" },
  { id: "yui", name: "ゆい", bio: "日常を少し便利にするものを作っています。" },
  { id: "haru", name: "はる", bio: "サークルでBotやツールを開発しています。" },
];

// These fields are UI-only fixtures until user and social APIs are agreed upon.
export const galleryPosts: GalleryPost[] = demoPosts.map((post, index) => ({
  ...post,
  author: authors[index % authors.length],
  description: post.comment,
  likes: [12, 8, 6, 5, 4, 3][index],
  comments: [3, 2, 1, 0, 1, 0][index],
}));

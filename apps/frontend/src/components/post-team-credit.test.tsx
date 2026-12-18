import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PostTeamCredit } from "./post-team-credit";

it("renders team and participant names as text without links or HTML", () => {
  const rendered = renderToStaticMarkup(
    <PostTeamCredit heading="h2" team={{ name: "<Team>", members: ["@春", "<b>秋</b>"] }} />,
  );
  expect(rendered).toContain("&lt;Team&gt;");
  expect(rendered).toContain("@春");
  expect(rendered).toContain("&lt;b&gt;秋&lt;/b&gt;");
  expect(rendered).not.toContain("<a ");
});

it("allows a team name with no participant names", () => {
  const rendered = renderToStaticMarkup(
    <PostTeamCredit heading="h4" team={{ name: "LOG", members: [] }} />,
  );
  expect(rendered).toContain("LOG");
  expect(rendered).not.toContain("<ul");
});

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clampPaneWidth } from '../apps/web/src/ui/resize.ts'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

test('3D studio chat side-rail uses a persisted ResizeHandle and desktop Hide/Show chat toggle', () => {
  const chatSrc = read('apps/web/src/components/Chat.tsx')
  const model3dSrc = read('apps/web/src/components/Model3dWorkspace.tsx')
  const chatCss = read('apps/web/src/styles/chat-workspace.css')

  assert.match(
    chatSrc,
    /storageKey:\s*'morehelm-pane-model3d-chat'/,
    'Chat.tsx must persist the 3D studio chat rail width via useResizablePane',
  )
  assert.match(
    chatSrc,
    /className="model3d-chat-resize-handle"/,
    'Chat.tsx must render a dedicated ResizeHandle between Model3dWorkspace and .chat-column',
  )
  assert.match(
    chatSrc,
    /chat-model-focus-chat-hidden/,
    'Chat.tsx must toggle chat-model-focus-chat-hidden when desktop chat is hidden in 3D studio',
  )

  assert.match(
    model3dSrc,
    /Hide chat/,
    'Model3dWorkspace must expose a 1-click Hide chat toggle on desktop',
  )
  assert.match(
    model3dSrc,
    /Show chat/,
    'Model3dWorkspace must expose a Show chat toggle when chat is collapsed',
  )
  assert.match(
    model3dSrc,
    /<ArtifactCollabBar\b/,
    'Model3dWorkspace must preserve the Live / co-editing ArtifactCollabBar',
  )

  assert.match(
    chatCss,
    /--model3d-chat-width:\s*clamp\(360px,\s*31vw,\s*480px\);/,
    'chat-workspace.css must define --model3d-chat-width defaulting to clamp(360px, 31vw, 480px)',
  )
  assert.match(
    chatCss,
    /\.chat-model-focus\s+\.chat-main\s*>\s*\.ui-resize-handle:not\(\.model3d-chat-resize-handle\)/,
    'chat-workspace.css must keep the 3D chat resize handle visible while hiding the workspace panel handle',
  )
  assert.match(
    chatCss,
    /\.chat-model-focus\.chat-model-focus-chat-hidden\s+\.chat-column/,
    'chat-workspace.css must collapse .chat-column when chat-model-focus-chat-hidden is active',
  )
  assert.match(
    chatCss,
    /\.chat-model-focus\.chat-model-focus-chat-hidden\s+\.model3d-chat-resize-handle/,
    'chat-workspace.css must hide the 3D chat resize handle when desktop chat is hidden',
  )

  // Verify default width calculation bounds stay inside 360px..480px for standard desktop viewports.
  assert.equal(clampPaneWidth(Math.round(1440 * 0.31), 360, 480), 446)
  assert.equal(clampPaneWidth(Math.round(1280 * 0.31), 360, 480), 397)
  assert.equal(clampPaneWidth(Math.round(1024 * 0.31), 360, 480), 360)
  assert.equal(clampPaneWidth(Math.round(1920 * 0.31), 360, 480), 480)
})

test('narrow chat columns switch composer layout via CSS container query without trapping QuoteSelection', () => {
  const chatCss = read('apps/web/src/styles/chat-workspace.css')
  const chatSrc = read('apps/web/src/components/Chat.tsx')

  assert.match(
    chatCss,
    /\.chat-column\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*chat-column;/s,
    '.chat-column must enable CSS inline-size container queries named chat-column',
  )
  assert.match(
    chatCss,
    /@container\s+chat-column\s*\(max-width:\s*560px\)\s*\{[\s\S]*?\.composer-setup-wide\s*\{\s*display:\s*none;\s*\}[\s\S]*?\.composer-setup-compact\s*\{\s*display:\s*flex;\s*\}/,
    'Narrow chat columns must switch from wide to compact composer controls via @container query',
  )
  assert.match(
    chatCss,
    /\.composer-bar-left\s*\{[^}]*flex:\s*1\s+1\s+0%;[^}]*min-width:\s*0;/s,
    '.composer-bar-left must shrink cleanly instead of overlapping .composer-bar-right',
  )

  // QuoteSelection uses position: fixed; keeping it outside .chat-column avoids any container-query fixed trapping.
  const chatColumnIdx = chatSrc.indexOf('<div className="chat-column">')
  const quoteIdx = chatSrc.indexOf('<QuoteSelection')
  assert.ok(chatColumnIdx > 0 && quoteIdx > 0, 'Chat.tsx must contain both .chat-column and QuoteSelection')
  assert.ok(
    quoteIdx < chatColumnIdx,
    'QuoteSelection must be rendered outside .chat-column so container-type: inline-size never traps position: fixed',
  )
})

test('Markdown tables scroll smoothly horizontally inside narrow chat columns instead of clipping', () => {
  const chatCss = read('apps/web/src/styles/chat-workspace.css')
  const markdownSrc = read('apps/web/src/components/MarkdownView.tsx')

  assert.match(
    markdownSrc,
    /<div className="md-table-wrap"/,
    'MarkdownView must wrap rendered tables in .md-table-wrap',
  )
  assert.match(
    chatCss,
    /\.msg-content\.msg-markdown\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s,
    '.msg-content.msg-markdown must set min-width: 0 and max-width: 100%',
  )
  assert.match(
    chatCss,
    /\.md-table-wrap\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;[^}]*overscroll-behavior-x:\s*contain;/s,
    '.md-table-wrap must constrain max-width: 100% and scroll horizontally with overscroll containment',
  )
})

test('sidebar Projects rows expose a dropdown menu with Rename and red Delete project confirmation', () => {
  const projectsSrc = read('apps/web/src/components/Projects.tsx')
  const convListSrc = read('apps/web/src/components/ConversationList.tsx')
  const appSrc = read('apps/web/src/App.tsx')

  assert.match(
    projectsSrc,
    /ariaLabel=\{`Actions for project \$\{project\.name\}`\}/,
    'Each sidebar project row must expose a DropdownMenu labeled for that project',
  )
  assert.match(
    projectsSrc,
    /className="sidebar-project-more"/,
    'Project action trigger must use sidebar-project-more so it never collides with conversation .sidebar-conv-more selectors',
  )
  assert.match(
    projectsSrc,
    /aria-label=\{`Open project \$\{project\.name\}`\}/,
    'Sidebar project row must preserve Open project <name> button accessibility',
  )
  assert.match(
    projectsSrc,
    /Open project/,
    'Project dropdown menu must include Open project',
  )
  assert.match(
    projectsSrc,
    /New chat in project/,
    'Project dropdown menu must include New chat in project',
  )
  assert.match(
    projectsSrc,
    /Rename…/,
    'Project dropdown menu must include Rename…',
  )
  assert.match(
    projectsSrc,
    /<DropdownMenuSeparator\s*\/>[\s\S]*?<DropdownMenuItem[\s\S]*?\bdanger\b[\s\S]*?<Icon name="trash"[\s\S]*?Delete project…/,
    'Project dropdown menu must include a separated red danger Delete project… item with trash icon',
  )
  assert.match(
    projectsSrc,
    /Chats inside this project stay in your Chats list; project files will be removed\./,
    'Delete project confirmation dialog must explain that chats remain while project files are removed',
  )
  assert.match(
    projectsSrc,
    /onProjectDeleted\?\.\(/,
    'ProjectsPanel must notify parent when a project is deleted from the sidebar',
  )
  assert.match(
    convListSrc,
    /onProjectDeleted\?: \(projectId: string\) => void/,
    'ConversationList must thread onProjectDeleted to ProjectsPanel',
  )
  assert.match(
    appSrc,
    /onProjectDeleted=\{\(deletedId\) =>/,
    'App.tsx must refresh conversations and close the project pane if the deleted project was open',
  )
})

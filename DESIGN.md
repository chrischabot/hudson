# Hudson workspace design

Hudson’s graphical clients follow the October 2026 Claude Code and Projects desktop captures. Use the shared Effect UI components for the shell, forms, conversation and panels. Keep host, project and session names drawn from the current workspace.

## Shell and navigation

Mission Control is the first screen. An ordinary launch opens the Inbox on Needs you. A link, notification or restored window opens where it says.

Use a 274 px resizable navigation column on a warm base and one inset paper sheet for the work. The column holds the name with compose and collapse, then Search, Inbox, Chief, Chats and Projects, then up to five recently visited conversations. Keep Hosts and Settings at its foot. Chats holds the full directory, its search and the archive. The Inbox count covers the whole account and never hides an unread source. A narrow screen opens the directory as a sheet. Preserve a visible 44 px trigger and return to the workspace after navigation.

## Conversation and panels

Keep the transcript and the pinned composer on the same 760 px measure. Render assistant prose directly on the canvas and user prompts on a light blue inset. Use the header for the thread title, session details and the actions menu. Put tool output behind disclosures. Files, diffs, browser previews and terminals share a quiet toolbar with the title first and actions alongside it.

## Inbox

One row is one decision or outcome: unread dot, source, who, subject with the question, plain status, priority bars and age. The subject opens the decision. The source opens its conversation. Rows never move or disappear while someone is reading or aiming. New work waits beside the list until it is asked for.

A decision is a short title, three chips and one card. Say what failed or is missing before anything reassuring. Put one named action in the floating dock with Reply beside it. The return mark appears only while that exact version has focus. A consequential action opens its scope first. A changed request withdraws the action until the change has been read. One press answers one card.

## Settings and lists

Use a centered dialog with a common header, a searchable section list and independently scrollable settings. Use a section picker on a narrow screen. Group preferences by scope. Label every field on screen, place its control alongside it at wide widths, and allow both to wrap on phones. Show current state in plain language. Use a short verb for an action and reserve warning colors for decisions that need attention.

## Foundations

The sheet is white in light mode and #202125 in dark mode on bases of #fafaf8 and #18191c. Other surfaces keep the shared theme tokens. Use system sans-serif for controls at 14/20 px, prose at 15/23 px and metadata at 12/18 px. Use the local serif for index headings and Geist Mono for code at 13/20 px. Space elements in 4, 8, 12, 16, 24 and 32 px increments. Use 6 px corners for small controls, 10 px for grouped content and 14 px for dialogs and the composer.

Use monochrome outline icons at 16 px with an accessible action name. Use blue for focus and activity, green for success, amber for attention and red for destructive actions. Preserve keyboard navigation, visible focus, reduced motion and bounded code scrolling. Terminal layouts adapt this hierarchy to character cells.

Size the touch target independently of the mark inside it. A 44 px switch button contains a centered 36 × 20 px track. A checkbox or radio has a visible 16 px mark in every state. Center a single line of composer text and its Send button on the same axis. Give expanding text equal top and bottom insets.

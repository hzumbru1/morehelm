import { useState } from 'react'
import { Button, Field, Input, SectionCard } from '../ui/index.js'

/** One box for everything that can come from GitHub: skills, plugins and `.mcpb` files. */
export function AddFromLink({ onCheck }: { onCheck: (link: string) => void }) {
  const [link, setLink] = useState('')
  return (
    <SectionCard
      title="Add from a link"
      description="Paste a public GitHub link to a skill, a plugin or a .mcpb file. You see everything in it before it is added."
    >
      <form
        className="settings-inline-row-end"
        onSubmit={(event) => {
          event.preventDefault()
          onCheck(link.trim())
        }}
      >
        <Field label="GitHub link" htmlFor="add-from-link" className="settings-grow">
          <Input
            id="add-from-link"
            inputMode="url"
            placeholder="https://github.com/owner/repository"
            value={link}
            onChange={(event) => setLink(event.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" disabled={!link.trim()}>
          Check link
        </Button>
      </form>
    </SectionCard>
  )
}

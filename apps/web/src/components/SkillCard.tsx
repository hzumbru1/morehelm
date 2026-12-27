import { useEffect, useState } from 'react'
import { parseSkillMarkdown } from '@morehelm/shared'
import { getSession } from '../api.js'
import { Button, SectionCard } from '../ui/index.js'
import { CodeBlock } from './CodeBlock.js'
import { OrgImportDialog } from './OrgImportDialog.js'

let askingRole: ReturnType<typeof getSession> | null = null

/** One request for all the cards that appear together: a reply can hold many. */
function askRole() {
  askingRole ??= getSession().finally(() => {
    askingRole = null
  })
  return askingRole
}

/** A skill an agent wrote in a reply. Only a click, and then the review, adds it. */
export function SkillCard({ content }: { content: string }) {
  const [canAdd, setCanAdd] = useState<boolean | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const skill = parseSkillMarkdown('SKILL.md', content)

  useEffect(() => {
    let active = true
    askRole()
      .then(({ role }) => {
        if (active) setCanAdd(role === 'owner' || role === 'admin')
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  return (
    <SectionCard
      layer="02"
      title={skill.name}
      description={skill.description || 'A new skill'}
      ariaLabel={`Skill: ${skill.name}`}
      actions={
        canAdd ? (
          <Button variant="primary" size="sm" onClick={() => setReviewing(true)}>
            Review and add
          </Button>
        ) : null
      }
    >
      {canAdd === false ? (
        <p className="muted small settings-zero-margin">
          An owner or admin of this workspace can add this skill.
        </p>
      ) : null}
      <CodeBlock code={content} lang="skill" complete />
      {reviewing ? (
        <OrgImportDialog request={{ skill: content }} onClose={() => setReviewing(false)} />
      ) : null}
    </SectionCard>
  )
}

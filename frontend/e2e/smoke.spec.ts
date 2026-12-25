import { test, expect } from '@playwright/test'
import { E2E_PASSWORD } from './data-dir'

test('admin sees the policy and findings panels render in mock mode', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await page.locator('#login-username').fill('super-user')
  await page.locator('#login-password').fill(E2E_PASSWORD)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()

  await expect(page.getByRole('button', { name: 'Network', exact: true })).toBeVisible()

  // Network → Policies: every policy view opens without crashing.
  await page.getByRole('button', { name: 'Policies', exact: true }).click()

  await page.getByRole('button', { name: 'Coverage', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Policy Coverage' })).toBeVisible()

  await page.getByRole('button', { name: 'Verdict', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Policy Verdict' })).toBeVisible()

  await page.getByRole('button', { name: 'Drift', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Policy Drift' })).toBeVisible()
  await expect(page.locator('.drift-panel')).toBeVisible()

  await page.getByRole('button', { name: 'Simulate', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Policy What-if Simulator' })).toBeVisible()
  await expect(page.locator('.sim-card')).toHaveCSS('display', 'flex')
  await expect(page.getByRole('button', { name: 'Apply Policy to Cluster' })).toBeDisabled()
  await expect(page.getByRole('button', { name: /Simulate Removal/ })).toHaveCount(0)

  // Mock mode lists the demo policies. Open one, preview a diff and simulate its removal.
  await page.getByLabel('Start from an existing policy').selectOption({
    label: 'production/allow-frontend-ingress',
  })
  await expect(page.locator('#sim-name')).toHaveValue('allow-frontend-ingress')
  await expect(page.locator('#sim-selector')).toHaveValue("app == 'frontend'")

  await page.locator('#sim-order').fill('700')
  await page.locator('.sim-simulate-btn').click()
  await expect(page.locator('.sim-result-title')).toContainText('Simulation result')
  await expect(page.locator('.sim-result-title')).toContainText('Replaces existing policy')
  await expect(page.getByText('Changes to existing policy')).toBeVisible()
  await expect(page.locator('.sim-diff-scalar')).toContainText('500')
  await expect(page.locator('.sim-diff-scalar')).toContainText('700')

  await page.getByRole('button', { name: /Simulate Removal/ }).click()
  await expect(page.locator('.sim-result-title')).toContainText('Removal simulation result')
  await expect(page.locator('.sim-result-title')).toContainText('Policy removed')
  await expect(page.locator('.sim-result')).toContainText('production/allow-frontend-ingress')
  await expect(page.getByText('Coverage does not change: no pod becomes covered or exposed.')).toBeVisible()

  // Security → Findings: the findings panel loads its data.
  await page.getByRole('button', { name: 'Security', exact: true }).click()
  await page.getByRole('button', { name: 'Findings', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Exposure Findings' })).toBeVisible()
  await expect(page.locator('.findings-panel .findings-message-error')).toHaveCount(0)
  await expect(page.locator('.findings-panel .finding-card, .findings-panel .empty-state').first()).toBeVisible()

  // Admin-only Tools tab and Users view are visible.
  await page.getByRole('button', { name: 'Tools', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Users', exact: true })).toBeVisible()

  expect(pageErrors).toEqual([])
})

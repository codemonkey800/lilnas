import type { MemberInfo } from 'src/api/api.types'
import {
  addedIds,
  initials,
  spendDetail,
  spendRows,
  toPerson,
  withoutUser,
  withUser,
} from 'src/app/generation/people'

const MEMBERS: MemberInfo[] = [
  { id: '1', username: 'jeremy', displayName: 'Jeremy', avatarUrl: null },
  { id: '2', username: 'sam_k', displayName: 'Sam K', avatarUrl: null },
]

describe('people', () => {
  it('names a member, and falls back for anyone else', () => {
    expect(toPerson('2', MEMBERS)).toMatchObject({
      name: 'Sam K',
      username: 'sam_k',
    })
    expect(toPerson('9', MEMBERS)).toMatchObject({
      name: '9',
      username: null,
    })
    expect(toPerson('9', MEMBERS, 'Gone').name).toBe('Gone')
  })

  it('takes initials from the first and last word', () => {
    expect(initials('Sam K')).toBe('SK')
    expect(initials('Jeremy')).toBe('JE')
    expect(initials('  ')).toBe('?')
  })

  it('lists an owner once, as an owner', () => {
    expect(
      addedIds({ ownerUserIds: ['1'], allowedUserIds: ['1', '2'] }),
    ).toEqual(['2'])
  })

  it('adds and removes ids without duplicates', () => {
    expect(withUser(['1'], '2')).toEqual(['1', '2'])
    expect(withUser(['1'], '1')).toEqual(['1'])
    expect(withoutUser(['1', '2'], '1')).toEqual(['2'])
  })

  const settings = {
    ownerUserIds: ['1'],
    allowedUserIds: ['2'],
    dailyCapUsd: 10,
  }

  it('shows everyone who may spend, biggest spender first', () => {
    const rows = spendRows(
      settings,
      [
        {
          userId: '3',
          userName: 'Removed',
          spentUsd: 1,
          capUsd: 10,
          roomAt: null,
        },
        {
          userId: '2',
          userName: 'sam',
          spentUsd: 10,
          capUsd: 10,
          roomAt: '2026-12-13T03:10:00.000Z',
        },
      ],
      MEMBERS,
    )

    expect(rows.map(r => [r.name, r.spentUsd, r.atCap])).toEqual([
      ['Sam K', 10, true],
      ['Removed', 1, false],
      ['Jeremy', 0, false],
    ])
    expect(rows.map(r => r.capUsd)).toEqual([10, 10, null])
    expect(rows.map(r => r.roomAt)).toEqual([
      '2026-12-13T03:10:00.000Z',
      null,
      null,
    ])
    expect(spendDetail(rows[0])).toBe('$10.00 of $10.00')
    expect(spendDetail(rows[2])).toBe('$0, no cap')
  })

  it('does not call a $0 spender capped when the cap is $0', () => {
    const rows = spendRows({ ...settings, dailyCapUsd: 0 }, [], MEMBERS)

    expect(rows.every(r => !r.atCap)).toBe(true)
  })
})

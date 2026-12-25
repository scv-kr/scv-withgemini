# Gemini Skills

`gemini.google.com`의 **Skills**에 등록해 `gemini-workspace` MCP 커넥터를 최대한 효율적으로 활용하기 위한 스킬 모음입니다.

## 언제 어떤 스킬을 쓰나요?

| 스킬 | 사용 시점 | 핵심 효과 |
| :--- | :--- | :--- |
| [fast-explore](fast-explore/SKILL.md) | 작업을 처음 수락하거나 코드베이스 구조·심볼·파일 내용을 파악할 때 | `batch_inspect`·`outline_files`·`ranges`로 탐색 왕복 횟수와 입력 토큰 대폭 절감 |
| [batch-edit-verify](batch-edit-verify/SKILL.md) | `edit` 작업에서 여러 위치를 수정하고 테스트/빌드 검증을 수행할 때 | `edit_file(edits/files)` 원자적 일괄 수정 + `run_check(names)` 병렬 검증 |
| [security-review](security-review/SKILL.md) | `review` 작업에서 보안·동시성·안정성·테스트 누락을 점검할 때 | 파일 수정 없이 근거(파일·줄 번호) 중심의 우선순위별 리뷰 리포트 작성 |

## 등록 방법

1. `gemini.google.com`의 **Skills** 메뉴에서 새 스킬을 만듭니다.
2. 각 폴더의 `SKILL.md` 내용을 그대로 복사해 등록합니다.

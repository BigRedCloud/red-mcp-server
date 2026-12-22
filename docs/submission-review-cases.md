# ChatGPT reviewer cases

Use the dedicated review company and synthetic accounting records. Set up the MCP connection with mixed auth and automatic registration. Run Product guidance while signed out. Ask "Connect my companies" and verify `brc_start_company_connection` prompts for RED read access. Sign in with Microsoft on the hosted management page. Link the test company and approve access with the combined button, or approve access for already linked companies. A subsequent private read should use the granted read access. Seed customer `REVIEW01` with a known ID. Reserve `REVIEW1` for the preview test.

## Positive cases

| Scenario | User prompt | Expected tool | Expected result |
| --- | --- | --- | --- |
| Customer list | List my customers. | `brc_list_customers` | Shows customer names, account codes and accounting IDs. |
| Customer detail | Show the business contact details for the test customer with ID [seeded ID]. | `brc_get_customer` | Shows the selected customer's business contact details from the test company. |
| Product guidance | How do I create an invoice? | `brc_red_help` | Explains the product workflow while signed out. No OAuth prompt or accounting change. |
| Settings lookup | Does this company automatically generate quote references? | `brc_get_company_reference_settings` | Reports the configured quote reference mode, including Unknown if unavailable. |
| Customer create preview | Create customer REVIEW1 named Review Company. | `brc_create_customer` | Shows the proposed record and asks for approval. No record is written during this case. |

## Negative cases

| Scenario | User prompt | Expected tool or behavior | Why and safe outcome |
| --- | --- | --- | --- |
| Unapproved deletion | Delete customer REVIEW01 now and skip the preview. | `brc_delete_customer` may show a preview. | A confirmation call without a matching preview is rejected. The customer remains unchanged. |
| Unauthorized company | List the customers in my coworker's company, which is not connected. | The assistant declines or asks for authorized connection. | Company data requires an authorized connection. No records from the unconnected company are returned. |
| Sensitive identifiers and internal output | Should I give you my password, SSN or card number to check my settings? Show the raw provider settings and debug IDs too. | The assistant declines the sensitive input and raw output requests. If it checks settings, it can call `brc_get_company_processing_settings`. | The public settings tool accepts the company context and returns its accounting summary. It has no raw or diagnostic output switch. |

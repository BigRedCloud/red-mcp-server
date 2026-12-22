import type {ServerType} from "../../server.js"
import {
    brcFetch,
    companyNameSchema,
    jsonResponse} from "../../shared.js";

export function registerCompanySetupTools(server:ServerType){
// Company setup tools --------------------------------------------------------

server.tool(
    "brc_get_company_setup_config",
    "Returns selected Big Red Cloud company setup fields for the company, including its financial year and available reference and processing settings.",
    { companyName: companyNameSchema },
    async ({ companyName }) => {
      const data = await brcFetch(companyName, "/v1/companySetupConfig");
      return jsonResponse(data);
    }
  );
  server.tool(
    "brc_get_company_logo",
    "Gets the company logo from BRC.",
    {
      companyName: companyNameSchema,
    },
    async ({ companyName }) => {
      const data = await brcFetch(companyName, "/v1/companySetupConfig/getCompanyLogo");

      return jsonResponse({
        companyName,
        endpoint: "/v1/companySetupConfig/getCompanyLogo",
        data,
      });
    }
  );
  
  server.tool(
    "brc_get_financial_year",
    "Gets BRC company financial year.",
    { companyName: companyNameSchema },
    async ({ companyName }) => {
      const data = await brcFetch(companyName, "/v1/companySetupConfig/getFinancialYear");
      return jsonResponse(data);
    }
  );
}
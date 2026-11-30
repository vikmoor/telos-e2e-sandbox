import * as pulumi from "@pulumi/pulumi";
import type * as inputs from "./types/input";
import type * as outputs from "./types/output";
export declare function getBranchEndpoints(args: GetBranchEndpointsArgs, opts?: pulumi.InvokeOptions): Promise<GetBranchEndpointsResult>;
/**
 * A collection of arguments for invoking getBranchEndpoints.
 */
export interface GetBranchEndpointsArgs {
    branchId: string;
    endpoints?: inputs.GetBranchEndpointsEndpoint[];
    id?: string;
    projectId: string;
}
/**
 * A collection of values returned by getBranchEndpoints.
 */
export interface GetBranchEndpointsResult {
    readonly branchId: string;
    readonly endpoints?: outputs.GetBranchEndpointsEndpoint[];
    readonly id: string;
    readonly projectId: string;
}
export declare function getBranchEndpointsOutput(args: GetBranchEndpointsOutputArgs, opts?: pulumi.InvokeOutputOptions): pulumi.Output<GetBranchEndpointsResult>;
/**
 * A collection of arguments for invoking getBranchEndpoints.
 */
export interface GetBranchEndpointsOutputArgs {
    branchId: pulumi.Input<string>;
    endpoints?: pulumi.Input<pulumi.Input<inputs.GetBranchEndpointsEndpointArgs>[] | undefined>;
    id?: pulumi.Input<string | undefined>;
    projectId: pulumi.Input<string>;
}
//# sourceMappingURL=getBranchEndpoints.d.ts.map